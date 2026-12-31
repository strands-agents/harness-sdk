from strands.sandbox.types import ExecutionResult

from strands_harness.sandbox import _SHELL_PROBE, _shell_of


class _Sandbox:
    def __init__(self, *results: ExecutionResult):
        self._results = list(results)
        self.probes = 0

    async def execute(self, command: str, **kwargs: object) -> ExecutionResult:
        assert command == _SHELL_PROBE
        self.probes += 1
        return self._results.pop(0) if len(self._results) > 1 else self._results[0]


async def test_recognises_powershell_by_its_edition_and_caches_per_sandbox():
    sandbox = _Sandbox(ExecutionResult(exit_code=0, stdout="Core\r\n", stderr=""))
    assert await _shell_of(sandbox) == "powershell"
    assert await _shell_of(sandbox) == "powershell"
    assert sandbox.probes == 1


async def test_treats_an_empty_expansion_as_sh():
    assert await _shell_of(_Sandbox(ExecutionResult(exit_code=0, stdout="\n", stderr=""))) == "sh"
    assert await _shell_of(_Sandbox(ExecutionResult(exit_code=0, stdout="|\n", stderr=""))) == "sh"


async def test_recognises_bash_by_its_version():
    sandbox = _Sandbox(ExecutionResult(exit_code=0, stdout="|5.2.15(1)-release\n", stderr=""))
    assert await _shell_of(sandbox) == "bash"


async def test_recognises_powershell_when_the_probe_line_has_the_separator():
    assert await _shell_of(_Sandbox(ExecutionResult(exit_code=0, stdout="Core|\r\n", stderr=""))) == "powershell"


async def test_does_not_cache_a_failed_probe():
    sandbox = _Sandbox(
        ExecutionResult(exit_code=1, stdout="", stderr=""),
        ExecutionResult(exit_code=0, stdout="Desktop\n", stderr=""),
    )
    assert await _shell_of(sandbox) == "sh"
    assert await _shell_of(sandbox) == "powershell"
    assert sandbox.probes == 2
