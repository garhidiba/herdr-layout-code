// A stand-in for Herdr's `net` module for node tests.
export const sockets = [];

export function resetNet() {
  sockets.length = 0;
}

export async function connect(host, port) {
  const sock = {
    host,
    port,
    written: [],
    closed: false,
    async write(data) {
      if (sock.closed) throw new Error("socket closed");
      sock.written.push(data);
    },
    async read() { return null; },
    close() { sock.closed = true; },
  };
  sockets.push(sock);
  return sock;
}

export default { connect };
