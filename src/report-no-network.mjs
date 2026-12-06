// Preload for report.test.ts: make every network primitive throw, so a `minerva report`
// subprocess that touched the network fails loudly instead of quietly succeeding.
import net from "node:net";
import dns from "node:dns";

function refuse(what) {
  return () => {
    process.stderr.write(`NETWORK_ATTEMPT: ${what}\n`);
    throw new Error(`network access refused in report test: ${what}`);
  };
}

net.Socket.prototype.connect = refuse("net.Socket.connect");
net.connect = refuse("net.connect");
net.createConnection = refuse("net.createConnection");
dns.lookup = refuse("dns.lookup");
dns.promises.lookup = refuse("dns.promises.lookup");
globalThis.fetch = refuse("fetch");
