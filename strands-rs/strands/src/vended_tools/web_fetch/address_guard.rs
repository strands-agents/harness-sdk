//! Classifies the addresses a host resolves to, so web fetch can refuse non-public targets.

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, ToSocketAddrs};
use std::pin::Pin;
use std::sync::Arc;

/// The IPv4 networks that are not public, as `(network, prefix length)`.
const NON_PUBLIC_V4: [(Ipv4Addr, u32); 10] = [
    (Ipv4Addr::new(0, 0, 0, 0), 8),      // unspecified / "this network"
    (Ipv4Addr::new(10, 0, 0, 0), 8),     // private
    (Ipv4Addr::new(100, 64, 0, 0), 10),  // shared address space (carrier-grade NAT)
    (Ipv4Addr::new(127, 0, 0, 0), 8),    // loopback
    (Ipv4Addr::new(169, 254, 0, 0), 16), // link-local
    (Ipv4Addr::new(172, 16, 0, 0), 12),  // private
    (Ipv4Addr::new(192, 0, 0, 0), 24),   // IETF protocol assignments
    (Ipv4Addr::new(192, 168, 0, 0), 16), // private
    (Ipv4Addr::new(224, 0, 0, 0), 4),    // multicast
    (Ipv4Addr::new(240, 0, 0, 0), 4),    // reserved, broadcast
];

/// The IPv6 networks that are not public, as `(network, prefix length)`.
const NON_PUBLIC_V6: [(Ipv6Addr, u32); 6] = [
    (Ipv6Addr::new(0, 0, 0, 0, 0, 0, 0, 0), 96), // unspecified, loopback, IPv4-compatible (deprecated)
    (Ipv6Addr::new(0xfc00, 0, 0, 0, 0, 0, 0, 0), 7), // unique local
    (Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 0), 10), // link-local
    (Ipv6Addr::new(0xfec0, 0, 0, 0, 0, 0, 0, 0), 10), // site-local (deprecated)
    (Ipv6Addr::new(0xff00, 0, 0, 0, 0, 0, 0, 0), 8), // multicast
    (Ipv6Addr::new(0x64, 0xff9b, 1, 0, 0, 0, 0, 0), 48), // local-use NAT64
];

/// The well-known NAT64 prefix, which carries an IPv4 address in its low 32 bits.
const NAT64: (Ipv6Addr, u32) = (Ipv6Addr::new(0x64, 0xff9b, 0, 0, 0, 0, 0, 0), 96);

/// The 6to4 prefix, which carries an IPv4 address in bits 16 to 47.
const SIX_TO_FOUR: u16 = 0x2002;

/// Resolves a host name to its addresses.
pub(super) type Lookup =
    Arc<dyn Fn(String) -> Pin<Box<dyn Future<Output = std::io::Result<Vec<IpAddr>>> + Send>> + Send + Sync>;

/// The [`Lookup`] of the operating system's resolver.
pub(super) fn system_lookup() -> Lookup {
    Arc::new(|host| {
        Box::pin(async move {
            tokio::task::spawn_blocking(move || {
                let addresses = (host.as_str(), 0).to_socket_addrs()?;
                Ok(addresses.map(|address| address.ip()).collect())
            })
            .await
            .map_err(std::io::Error::other)?
        })
    })
}

/// Whether `address` is outside every non-public range.
pub(super) fn is_public_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => is_public_v4(address),
        IpAddr::V6(address) => {
            let [_, a, b, .., g, h] = address.segments();
            if contains_v6(NAT64, address) {
                is_public_v4(ipv4_from(g, h))
            } else if let Some(mapped) = address.to_ipv4_mapped() {
                is_public_v4(mapped)
            } else if address.segments()[0] == SIX_TO_FOUR {
                is_public_v4(ipv4_from(a, b))
            } else {
                !NON_PUBLIC_V6.iter().any(|network| contains_v6(*network, address))
            }
        }
    }
}

/// Whether `host` (a name or an IP literal, IPv6 in brackets or not) resolves to at least one
/// address and every one of them is public.
///
/// # Errors
///
/// When `host` cannot be resolved.
pub(super) async fn is_public_host(host: &str, lookup: &Lookup) -> std::io::Result<bool> {
    let literal = host.trim_start_matches('[').trim_end_matches(']');
    let addresses = match literal.parse::<IpAddr>() {
        Ok(address) => vec![address],
        Err(_) => lookup(host.to_owned()).await?,
    };
    Ok(!addresses.is_empty() && addresses.iter().all(|address| is_public_address(*address)))
}

fn is_public_v4(address: Ipv4Addr) -> bool {
    !NON_PUBLIC_V4.iter().any(|(network, prefix)| {
        let mask = u32::MAX << (32 - prefix);
        address.to_bits() & mask == network.to_bits()
    })
}

fn contains_v6((network, prefix): (Ipv6Addr, u32), address: Ipv6Addr) -> bool {
    let mask = u128::MAX << (128 - prefix);
    address.to_bits() & mask == network.to_bits()
}

fn ipv4_from(high: u16, low: u16) -> Ipv4Addr {
    Ipv4Addr::from_bits((u32::from(high) << 16) | u32::from(low))
}

/// A [`Lookup`] that answers from `entries` and fails for every other host.
#[cfg(test)]
pub(super) fn table(entries: &'static [(&'static str, &'static [&'static str])]) -> Lookup {
    Arc::new(move |host| {
        Box::pin(async move {
            let Some((_, addresses)) = entries.iter().find(|(name, _)| *name == host) else {
                return Err(std::io::Error::other("no such host"));
            };
            Ok(addresses.iter().map(|address| address.parse().unwrap()).collect())
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_loopback_link_local_private_and_reserved_ipv4() {
        for address in [
            "0.0.0.0",
            "0.1.2.3",
            "10.0.0.5",
            "100.64.0.1",
            "100.127.255.255",
            "127.0.0.1",
            "127.255.255.254",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.255",
            "192.0.0.1",
            "192.168.1.1",
            "224.0.0.1",
            "239.255.255.255",
            "240.0.0.1",
            "255.255.255.255",
        ] {
            assert!(!is_public_address(address.parse().unwrap()), "{address}");
        }
    }

    #[test]
    fn allows_public_ipv4_next_to_the_refused_ranges() {
        for address in [
            "1.1.1.1",
            "8.8.8.8",
            "93.184.216.34",
            "100.128.0.1",
            "172.32.0.1",
            "192.0.2.1",
            "198.18.0.1",
            "198.51.100.1",
            "203.0.113.1",
        ] {
            assert!(is_public_address(address.parse().unwrap()), "{address}");
        }
    }

    #[test]
    fn refuses_non_public_ipv6() {
        for address in [
            "::",
            "::1",
            "::2",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "febf::1",
            "fec0::1",
            "ff02::1",
        ] {
            assert!(!is_public_address(address.parse().unwrap()), "{address}");
        }
    }

    #[test]
    fn allows_public_ipv6() {
        for address in ["2001:4860:4860::8888", "2606:4700:4700::1111", "2001:db8::1"] {
            assert!(is_public_address(address.parse().unwrap()), "{address}");
        }
    }

    #[test]
    fn classifies_an_ipv4_mapped_address_by_the_ipv4_address_it_carries() {
        assert!(!is_public_address("::ffff:127.0.0.1".parse().unwrap()));
        assert!(!is_public_address("::ffff:10.0.0.5".parse().unwrap()));
        assert!(is_public_address("::ffff:8.8.8.8".parse().unwrap()));
    }

    #[test]
    fn refuses_every_ipv4_compatible_address() {
        assert!(!is_public_address("::a00:5".parse().unwrap()));
        assert!(!is_public_address("::808:808".parse().unwrap()));
    }

    #[test]
    fn classifies_a_nat64_address_by_the_ipv4_address_it_carries() {
        for address in ["64:ff9b::a00:5", "64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe"] {
            assert!(!is_public_address(address.parse().unwrap()), "{address}");
        }
        assert!(is_public_address("64:ff9b::808:808".parse().unwrap()));
    }

    #[test]
    fn refuses_the_local_use_nat64_prefix() {
        assert!(!is_public_address("64:ff9b:1::1".parse().unwrap()));
        assert!(!is_public_address("64:ff9b:1::808:808".parse().unwrap()));
    }

    #[test]
    fn classifies_a_6to4_address_by_the_ipv4_address_it_carries() {
        for address in [
            "2002:a00:5::1",
            "2002:a9fe:a9fe::",
            "2002:7f00:1::",
            "2002:c0a8:101::1",
            "2002:6440:1::1",
        ] {
            assert!(!is_public_address(address.parse().unwrap()), "{address}");
        }
        assert!(is_public_address("2002:808:808::1".parse().unwrap()));
    }

    #[tokio::test]
    async fn classifies_an_ip_literal_without_a_lookup() {
        let lookup = table(&[]);
        assert!(!is_public_host("127.0.0.1", &lookup).await.unwrap());
        assert!(!is_public_host("[::1]", &lookup).await.unwrap());
        assert!(!is_public_host("::ffff:127.0.0.1", &lookup).await.unwrap());
        assert!(is_public_host("93.184.216.34", &lookup).await.unwrap());
    }

    #[tokio::test]
    async fn is_public_only_when_every_address_of_the_host_is_public() {
        let lookup = table(&[
            ("public.example", &["93.184.216.34", "2606:4700:4700::1111"]),
            ("internal.example", &["10.0.0.5"]),
            ("mixed.example", &["93.184.216.34", "169.254.169.254"]),
        ]);
        assert!(is_public_host("public.example", &lookup).await.unwrap());
        assert!(!is_public_host("internal.example", &lookup).await.unwrap());
        assert!(!is_public_host("mixed.example", &lookup).await.unwrap());
    }

    #[tokio::test]
    async fn is_not_public_when_the_host_resolves_to_no_address() {
        let lookup = table(&[("empty.example", &[])]);
        assert!(!is_public_host("empty.example", &lookup).await.unwrap());
    }

    #[tokio::test]
    async fn fails_when_the_host_cannot_be_resolved() {
        let lookup = table(&[]);
        assert!(is_public_host("unknown.example", &lookup).await.is_err());
    }

    #[tokio::test]
    async fn the_system_lookup_resolves_localhost_to_a_loopback_address() {
        assert!(!is_public_host("localhost", &system_lookup()).await.unwrap());
    }
}
