// Who may use OpenCode-Voice:
// - The server listens on 127.0.0.1 only. The phone reaches it through `tailscale serve`,
//   which runs on this PC, connects from loopback and adds the `Tailscale-User-Login` header
//   for the signed-in tailnet user.
// - A request carrying that header must name an allowed login (config.json `allowedLogins`).
// - A request without it is allowed only when its Host is a loopback name (127.0.0.1,
//   localhost, ::1): that is the desktop window on this PC. A request whose Host is the
//   Tailscale name came through `tailscale serve`, which may forward without the header
//   (tagged devices, funnel), so it must always carry an allowed login.
// - The Host must be one of our own names, so a web page using DNS rebinding to reach
//   127.0.0.1 cannot pass (it would carry its own domain as Host).
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function hostName(host) {
	const h = String(host ?? "").trim().toLowerCase();
	if (!h) return "";
	const v6 = /^\[([^\]]+)\](?::\d+)?$/.exec(h);
	if (v6) return v6[1];
	const i = h.lastIndexOf(":");
	if (i > -1 && /^\d+$/.test(h.slice(i + 1))) return h.slice(0, i);
	return h;
}

/**
 * @param {{allowedLogins?: string[], tailscaleHost?: string}} options
 * @returns {(req) => {ok: true, who: string} | {ok: false, status: number, error: string}}
 */
export function createAuth({ allowedLogins = [], tailscaleHost = "" } = {}) {
	const logins = new Set(allowedLogins.map(l => String(l).trim().toLowerCase()).filter(Boolean));
	const localHosts = new Set(["127.0.0.1", "localhost", "::1"]);
	const hosts = new Set(localHosts);
	if (tailscaleHost) hosts.add(String(tailscaleHost).trim().toLowerCase());
	return req => {
		if (!LOOPBACK.has(req.socket?.remoteAddress)) return { ok: false, status: 403, error: "only this PC or Tailscale" };
		const host = hostName(req.headers.host);
		if (!hosts.has(host)) return { ok: false, status: 403, error: "unknown host" };
		const header = req.headers["tailscale-user-login"];
		if (header === undefined) {
			if (localHosts.has(host)) return { ok: true, who: "this PC" };
			return { ok: false, status: 403, error: "a Tailscale login is required" };
		}
		const login = String(header).trim().toLowerCase();
		if (!logins.has(login)) return { ok: false, status: 403, error: "this Tailscale account is not allowed" };
		return { ok: true, who: login };
	};
}
