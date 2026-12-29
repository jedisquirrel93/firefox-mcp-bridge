// Mutual authentication with the MCP server. Both sides prove they know the
// shared token without sending it, so a program that grabs the port first
// learns nothing and can't issue commands.
//
// Each proof is HMAC-SHA256(token, "fmb2|<side>|<port>|<client nonce>|<server
// nonce>"). The side stops one side's proof being replayed as the other's.
// The port stops an impostor relaying to the real server on another port.

const hex = (bytes) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');

export const makeNonce = () => hex(crypto.getRandomValues(new Uint8Array(32)));

const isHex64 = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);

async function keyFor(token) {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

const message = (side, port, clientNonce, serverNonce) =>
  new TextEncoder().encode(['fmb2', side, port, clientNonce, serverNonce].join('|'));

export async function serverProofIsValid({ token, port, clientNonce, serverNonce, proof }) {
  if (!isHex64(serverNonce) || !isHex64(proof)) return false;
  const bytes = Uint8Array.from(proof.match(/../g), (h) => parseInt(h, 16));
  return crypto.subtle.verify('HMAC', await keyFor(token), bytes, message('server', port, clientNonce, serverNonce));
}

export async function clientProof({ token, port, clientNonce, serverNonce }) {
  return hex(await crypto.subtle.sign('HMAC', await keyFor(token), message('client', port, clientNonce, serverNonce)));
}
