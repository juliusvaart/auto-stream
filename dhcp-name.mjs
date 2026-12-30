// Keeps this Pi's name known to the router.
//
// Many routers derive local DNS names (platenspeler.lan) from their DHCP leases, and lose
// those when they restart. The Pi renews its lease only after hours; until then Roon cannot
// resolve the stream URL and ends playback at once. So check the name, and when it is gone
// send the renewal early. The address and the system's DHCP client are left alone.
import os from 'os';
import fs from 'fs';
import dgram from 'dgram';
import { randomBytes } from 'crypto';
import { Resolver } from 'dns/promises';

const CHECK_INTERVAL = 60_000;
const REPLY_TIMEOUT = 3000;
const MAGIC_COOKIE = Buffer.from([99, 130, 83, 99]);
const DHCPREQUEST = 3, DHCPACK = 5;

const ipBytes = (ip) => Buffer.from(ip.split('.').map(Number));

// Interface, address and gateway of the default route; the gateway is taken to be the DHCP server.
function defaultRoute() {
    for (const line of fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
        const [iface, destination, gateway] = line.split('\t');
        if (destination !== '00000000' || gateway === '00000000') continue;
        const own = os.networkInterfaces()[iface]?.find(a => a.family === 'IPv4');
        // The kernel prints the address in host byte order: little-endian on a Pi.
        if (own) return { address: own.address, mac: own.mac, gateway: [...Buffer.from(gateway, 'hex')].reverse().join('.') };
    }
    return null;
}

// A DHCPREQUEST as sent in the RENEWING state (RFC 2131 §4.3.2): current address in ciaddr.
export function renewRequest({ xid, address, mac, hostname }) {
    const packet = Buffer.alloc(300);
    packet.set([1, 1, 6, 0]); // BOOTREQUEST, Ethernet, 6-byte hardware address
    xid.copy(packet, 4);
    ipBytes(address).copy(packet, 12);
    Buffer.from(mac.replaceAll(':', ''), 'hex').copy(packet, 28);
    const name = Buffer.from(hostname);
    Buffer.concat([
        MAGIC_COOKIE,
        Buffer.from([53, 1, DHCPREQUEST]),
        Buffer.from([12, name.length]), name,
        Buffer.from([255]),
    ]).copy(packet, 236);
    return packet;
}

// The DHCP message type of a reply to our request, or null when it is something else.
export function replyType(packet, xid) {
    if (packet.length < 240 || packet[0] !== 2 || !packet.subarray(4, 8).equals(xid)) return null;
    for (let i = 240; i < packet.length && packet[i] !== 255;) {
        if (packet[i] === 0) { i++; continue; }
        if (packet[i] === 53) return packet[i + 2] ?? null;
        i += 2 + packet[i + 1];
    }
    return null;
}

function renewLease({ address, mac, gateway }) {
    return new Promise((resolve, reject) => {
        const xid = randomBytes(4);
        const socket = dgram.createSocket('udp4');
        const finish = (err) => { clearTimeout(timer); socket.close(); if (err) reject(err); else resolve(); };
        const timer = setTimeout(() => finish(new Error(`no DHCP reply from ${gateway}`)), REPLY_TIMEOUT);
        socket.on('error', finish);
        socket.on('message', (msg) => {
            const type = replyType(msg, xid);
            if (type !== null) finish(type === DHCPACK ? null : new Error(`${gateway} refused the lease renewal`));
        });
        socket.bind(0, address, () => {
            socket.send(renewRequest({ xid, address, mac, hostname: os.hostname() }), 67, gateway);
        });
    });
}

async function isUnknown(host) {
    try {
        // A new resolver each time, so a changed /etc/resolv.conf is picked up.
        await new Resolver({ timeout: 2000, tries: 2 }).resolve4(host);
        return false;
    } catch (err) {
        // Anything else (timeout, refused) means DNS is down, not that the name is gone.
        return err.code === 'ENOTFOUND' || err.code === 'ENODATA';
    }
}

export function keepNameRegistered(host, log) {
    // Only a name the router derives from our DHCP host name; .local is mDNS.
    const name = host.toLowerCase();
    if (!name.startsWith(`${os.hostname().toLowerCase()}.`) || name.endsWith('.local')) return;

    let lastMessage = '';
    const report = (msg) => { if (msg !== lastMessage) log(msg); lastMessage = msg; };

    async function check() {
        try {
            if (await isUnknown(host)) {
                const route = defaultRoute();
                if (!route) throw new Error('no default route');
                await renewLease(route);
                report(`${host} was unknown to the router: DHCP lease renewed to register it again`);
            } else {
                lastMessage = '';
            }
        } catch (err) {
            report(`${host} is unknown to the router and could not be registered: ${err.message}`);
        }
        setTimeout(check, CHECK_INTERVAL);
    }
    check();
}
