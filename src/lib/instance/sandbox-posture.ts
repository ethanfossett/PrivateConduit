export interface SandboxPosture {
	sandboxed: boolean;
	sandboxMode: "bwrap" | "host";
	networkIsolated: boolean;
}

export function detectSandboxPosture(
	env: NodeJS.ProcessEnv = process.env,
): SandboxPosture {
	const isBwrap =
		env["CONDUIT_SANDBOX"] === "bwrap" ||
		env["CONDUIT_CODE_SANDBOX"] === "bwrap";

	if (isBwrap) {
		return {
			sandboxed: true,
			sandboxMode: "bwrap",
			networkIsolated: env["CONDUIT_SANDBOX_NO_NET"] === "1",
		};
	}

	return {
		sandboxed: false,
		sandboxMode: "host",
		networkIsolated: false,
	};
}
