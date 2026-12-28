// Teams build their members through the harness, which resolves a Bedrock model by default and
// reads its region at construction time — so construction needs a region present before any request.
process.env.AWS_REGION ??= 'us-east-1'

// Telemetry keys off this standard OTEL selector; scrub it so agent-construction tests never stand
// up a real exporter because of the host/CI environment.
delete process.env.OTEL_TRACES_EXPORTER
