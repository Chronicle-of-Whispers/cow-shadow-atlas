// Default range of TCP ports the local server will try to bind to (inclusive).
// The server walks from `start` upward until it finds a free port. Single source
// of truth shared by the server, the http listener and the plugin settings.
export const DEFAULT_PORT_RANGE: Readonly<PortRange> = Object.freeze({ start: 8000, end: 8099 });

// Default network interface the server binds to. '0.0.0.0' makes it reachable
// from other devices on the LAN; '127.0.0.1' restricts it to this machine only.
export const DEFAULT_BIND_HOST = '0.0.0.0';

export interface PortRange
{
    start: number;
    end: number;
}
