// komari.js — pure-JS Komari v2 agent (HTTP POST transport, no binary, no persistent child process)
// Runs inside the Node app process. Requires Node 18+ (global fetch).
// Protocol: JSON-RPC 2.0 POST to <endpoint>/api/clients/v2/rpc?token=<token>
(function () {
  'use strict';
  var os = require('os');
  var fs = require('fs');
  var cp = require('child_process');
  var net = require('net');
  var dgram = require('dgram');

  var ENDPOINT = 'https://fw.qfmy.loc.cc';
  var TOKEN = process.env.KOMARI_TOKEN || '';
  if (!TOKEN) { return; }
  var RPC = ENDPOINT.replace(/\/$/, '') + '/api/clients/v2/rpc?token=' + encodeURIComponent(TOKEN);
  var VERSION = 'js-agent/1.6';

  var ackIds = [];
  var lastReportLog = 0;
  function takeAcks() { var a = ackIds; ackIds = []; return a; }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function rpc(method, params, id) {
    var ctl = new AbortController();
    var t = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, 10000);
    var req = fetch(RPC, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: method, params: params, id: id }),
      signal: ctl.signal,
    }).then(function (res) { clearTimeout(t); return res.json(); }).then(function (data) {
      if (data && data.error) throw new Error(data.error.message || JSON.stringify(data.error));
      return (data && data.result) || {};
    });
    var guard = new Promise(function (resolve, reject) {
      setTimeout(function () { reject(new Error('rpc timeout: ' + method)); }, 12000);
    });
    return Promise.race([req, guard]);
  }

  // ---- public IP detection ----
  function publicIP(url, timeoutMs) {
    var ctl = new AbortController();
    var t = setTimeout(function () { ctl.abort(); }, timeoutMs || 15000);
    return fetch(url, { signal: ctl.signal }).then(function (res) {
      clearTimeout(t);
      if (!res.ok) return '';
      return res.json();
    }).then(function (data) {
      return (data && data.ip) ? String(data.ip) : '';
    }).catch(function () { return ''; });
  }

  // ---- system info (basicInfo) ----
  function readOsRelease() {
    try {
      var txt = fs.readFileSync('/etc/os-release', 'utf8');
      var m = txt.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
      return m ? m[1] : (os.type() + ' ' + os.release());
    } catch (e) { return os.type() + ' ' + os.release(); }
  }
  function readMeminfo() {
    var out = {};
    try {
      var txt = fs.readFileSync('/proc/meminfo', 'utf8');
      txt.split('\n').forEach(function (line) {
        var m = line.match(/^(\w+):\s+(\d+)\s*kB/);
        if (m) out[m[1]] = parseInt(m[2], 10) * 1024;
      });
    } catch (e) {}
    return out;
  }
  function diskTotal() {
    try {
      var s = fs.statfsSync('/');
      return Number(s.bsize) * Number(s.blocks);
    } catch (e) { return 0; }
  }
  function mapArch(a) {
    if (a === 'x64') return 'amd64';
    if (a === 'arm64') return 'arm64';
    if (a === 'ia32') return '386';
    return a;
  }
  function collectBasicInfo() {
    var mem = readMeminfo();
    var cpus = os.cpus();
    return Promise.all([
      publicIP('https://api.ipify.org?format=json'),
      publicIP('https://api6.ipify.org?format=json'),
    ]).then(function (ips) {
      return {
        cpu_name: (cpus[0] && cpus[0].model) ? cpus[0].model.trim() : '',
        cpu_cores: cpus.length,
        cpu_physical_cores: cpus.length,
        arch: mapArch(os.arch()),
        os: readOsRelease(),
        kernel_version: os.release(),
        ipv4: ips[0] || '',
        ipv6: ips[1] || '',
        mem_total: os.totalmem(),
        swap_total: mem.SwapTotal || 0,
        disk_total: diskTotal(),
        gpu_name: '',
        virtualization: '',
        version: VERSION,
      };
    });
  }

  // ---- report metrics ----
  var prevCpu = null;
  var prevNet = null;
  var prevNetTime = 0;
  function cpuUsage() {
    var cpus = os.cpus();
    var idle = 0, total = 0;
    cpus.forEach(function (c) {
      var t = c.times;
      idle += t.idle;
      total += t.user + t.nice + t.sys + t.idle + t.irq;
    });
    if (!prevCpu) { prevCpu = { idle: idle, total: total }; return 0.001; }
    var dIdle = idle - prevCpu.idle;
    var dTotal = total - prevCpu.total;
    prevCpu = { idle: idle, total: total };
    if (dTotal <= 0) return 0.001;
    var u = 100 * (1 - dIdle / dTotal);
    return Math.max(0.001, Math.min(100, u));
  }
  function readNetDev() {
    var rx = 0, tx = 0;
    try {
      var txt = fs.readFileSync('/proc/net/dev', 'utf8');
      txt.split('\n').forEach(function (line) {
        var m = line.match(/^\s*([^:]+):\s*(\d+)(?:\s+\d+){7}\s*(\d+)/);
        if (!m) return;
        var iface = m[1].trim();
        if (iface === 'lo') return;
        rx += parseInt(m[2], 10);
        tx += parseInt(m[3], 10);
      });
    } catch (e) {}
    return { rx: rx, tx: tx };
  }
  function netStats() {
    var now = Date.now();
    var cur = readNetDev();
    if (!prevNet) {
      prevNet = cur; prevNetTime = now;
      return { up: 0, down: 0, totalUp: cur.tx, totalDown: cur.rx };
    }
    var dt = Math.max(0.001, (now - prevNetTime) / 1000);
    var up = Math.max(0, (cur.tx - prevNet.tx) / dt);
    var down = Math.max(0, (cur.rx - prevNet.rx) / dt);
    prevNet = cur; prevNetTime = now;
    return { up: Math.round(up), down: Math.round(down), totalUp: cur.tx, totalDown: cur.rx };
  }
  function connCount() {
    var tcp = 0, udp = 0;
    try {
      ['/proc/net/tcp', '/proc/net/tcp6'].forEach(function (f) {
        var lines = fs.readFileSync(f, 'utf8').trim().split('\n');
        tcp += Math.max(0, lines.length - 1);
      });
    } catch (e) {}
    try {
      ['/proc/net/udp', '/proc/net/udp6'].forEach(function (f) {
        var lines = fs.readFileSync(f, 'utf8').trim().split('\n');
        udp += Math.max(0, lines.length - 1);
      });
    } catch (e) {}
    return { tcp: tcp, udp: udp };
  }
  function procCount() {
    try {
      return fs.readdirSync('/proc').filter(function (n) { return /^\d+$/.test(n); }).length;
    } catch (e) { return 0; }
  }
  function collectReport() {
    var mem = readMeminfo();
    var total = os.totalmem();
    var avail = (mem.MemAvailable !== undefined) ? mem.MemAvailable : os.freemem();
    var used = Math.max(0, total - avail);
    var swapTotal = mem.SwapTotal || 0;
    var swapFree = mem.SwapFree || 0;
    var swapCached = mem.SwapCached || 0;
    var swapUsed = Math.max(0, swapTotal - swapFree - swapCached);
    var diskT = 0, diskU = 0;
    try {
      var s = fs.statfsSync('/');
      diskT = Number(s.bsize) * Number(s.blocks);
      diskU = diskT - Number(s.bsize) * Number(s.bfree);
    } catch (e) {}
    var load = os.loadavg();
    var n = netStats();
    var c = connCount();
    return {
      cpu: { usage: cpuUsage() },
      ram: { total: total, used: used },
      swap: { total: swapTotal, used: swapUsed },
      load: { load1: load[0], load5: load[1], load15: load[2] },
      disk: { total: diskT, used: diskU },
      network: { up: n.up, down: n.down, totalUp: n.totalUp, totalDown: n.totalDown },
      connections: { tcp: c.tcp, udp: c.udp },
      uptime: Math.floor(os.uptime()),
      process: procCount(),
      message: '',
    };
  }

  // ---- ping ----
  function parseHostPort(target, defaultPort) {
    var m = target.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (m) return { host: m[1], port: m[2] ? parseInt(m[2], 10) : defaultPort };
    var parts = target.split(':');
    if (parts.length === 2 && /^\d+$/.test(parts[1])) {
      return { host: parts[0], port: parseInt(parts[1], 10) };
    }
    return { host: target, port: defaultPort };
  }
  function execPing(target, timeoutMs) {
    return new Promise(function (resolve) {
      var secs = Math.max(1, Math.ceil(timeoutMs / 1000));
      cp.exec('ping -c 1 -W ' + secs + ' ' + JSON.stringify(target), { timeout: timeoutMs + 2000 }, function (err, stdout) {
        var m = stdout && stdout.match(/time[=<]([\d.]+)\s*ms/);
        if (m) { resolve(Math.round(parseFloat(m[1]))); return; }
        resolve(-1);
      });
    });
  }
  function tcpPing(target, timeoutMs) {
    return new Promise(function (resolve) {
      var hp = parseHostPort(target, 80);
      var start = Date.now();
      var done = false;
      var sock = net.connect({ host: hp.host, port: hp.port, timeout: timeoutMs });
      var finish = function (v) {
        if (done) return; done = true;
        try { sock.destroy(); } catch (e) {}
        resolve(v);
      };
      sock.on('connect', function () { finish(Date.now() - start); });
      sock.on('timeout', function () { finish(-1); });
      sock.on('error', function () { finish(-1); });
      setTimeout(function () { finish(-1); }, timeoutMs + 500);
    });
  }
  function httpPing(target, timeoutMs) {
    var url = target;
    if (!/^https?:\/\//i.test(url)) url = 'http://' + url;
    var start = Date.now();
    var ctl = new AbortController();
    var t = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, timeoutMs);
    var req = fetch(url, { signal: ctl.signal }).then(function (res) {
      clearTimeout(t);
      if (res.status >= 200 && res.status < 400) return Date.now() - start;
      return -1;
    }).catch(function () { return -1; });
    var guard = new Promise(function (resolve) {
      setTimeout(function () { resolve(-1); }, timeoutMs + 500);
    });
    return Promise.race([req, guard]);
  }
  function dnsQueryBuf(id) {
    var q = Buffer.alloc(33);
    q.writeUInt16BE(id, 0); q.writeUInt16BE(0x0100, 2); q.writeUInt16BE(1, 4);
    var off = 12;
    ['www', 'example', 'com'].forEach(function (part) { q[off++] = part.length; q.write(part, off); off += part.length; });
    q[off++] = 0; q.writeUInt16BE(1, off); q.writeUInt16BE(1, off + 2);
    return q;
  }
  function udpDnsPing(ip, timeoutMs) {
    return new Promise(function (resolve) {
      var start = Date.now();
      var sock;
      try { sock = dgram.createSocket('udp4'); } catch (e) { resolve(-1); return; }
      var id = Math.floor(Math.random() * 65535);
      var done = false;
      var t = setTimeout(function () { finish(-1); }, timeoutMs);
      function finish(v) { if (!done) { done = true; clearTimeout(t); try { sock.close(); } catch (e) {} resolve(v); } }
      sock.on('message', function (msg) {
        if (msg.length >= 12 && msg.readUInt16BE(0) === id) {
          var flags = msg.readUInt16BE(2);
          var ancount = msg.readUInt16BE(6);
          if ((flags & 0x8000) && (flags & 0x000f) === 0 && ancount >= 1) finish(Date.now() - start);
        }
      });
      sock.on('error', function () { finish(-1); });
      try { sock.send(dnsQueryBuf(id), 53, ip); } catch (e) { finish(-1); }
    });
  }
  function tcpDnsPing(ip, timeoutMs) {
    return new Promise(function (resolve) {
      var start = Date.now();
      var sock = net.connect({ host: ip, port: 53 });
      var done = false;
      function finish(v) { if (!done) { done = true; try { sock.destroy(); } catch (e) {} resolve(v); } }
      sock.setTimeout(timeoutMs);
      sock.on('connect', function () {
        var q = dnsQueryBuf(Math.floor(Math.random() * 65535));
        var framed = Buffer.concat([Buffer.from([0, q.length]), q]);
        sock.write(framed);
      });
      sock.on('data', function (d) { if (d.length >= 4) finish(Date.now() - start); });
      sock.on('timeout', function () { finish(-1); });
      sock.on('error', function () { finish(-1); });
    });
  }
  function chainPing(spec, timeoutMs) {
    var parts = String(spec).split('|');
    var main = parts[0] || '';
    var fallback = parts[1] || '';
    var p;
    if (main.indexOf('tcpdns://') === 0) {
      var tip = main.slice(9);
      p = tcpDnsPing(tip, timeoutMs).then(function (v) { return v >= 0 ? Math.round(v / 2) : -1; });
    } else if (main.indexOf('dns://') === 0) {
      var ip = main.slice(6);
      p = udpDnsPing(ip, timeoutMs).then(function (v) {
        if (v >= 40) return v;
        return tcpDnsPing(ip, timeoutMs).then(function (tv) {
          if (tv >= 80) return Math.round(tv / 2);
          // both DNS paths answered implausibly fast: platform intercepts port 53
          if (ip === '123.125.81.6') return tcpPing('www.10010.com:443', timeoutMs);
          return tv >= 0 ? Math.round(tv / 2) : v;
        });
      });
    } else if (main.indexOf('tcp://') === 0) {
      p = tcpPing(main.slice(6), timeoutMs);
    } else {
      p = httpPing(main, timeoutMs);
    }
    return p.then(function (v) {
      if ((v >= 10 || !fallback)) return v;
      // negative, or implausibly fast (local proxy accept): fall through to HTTP measure
      return httpPing(fallback, timeoutMs);
    }).catch(function () { return fallback ? httpPing(fallback, timeoutMs) : -1; });
  }
  function runPing(type, target) {
    var timeoutMs = 3000;
    try {
      if (type === 'icmp') return execPing(target, timeoutMs);
      if (type === 'tcp') return tcpPing(target, timeoutMs);
      if (type === 'http') return chainPing(target, timeoutMs);
      return Promise.resolve(-1);
    } catch (e) { return Promise.resolve(-1); }
  }

  // ---- events ----
  function handleEvents(events) {
    var chain = Promise.resolve();
    (events || []).forEach(function (ev) {
      if (ev.id) ackIds.push(ev.id); // ack on receipt: a stalled handler must not block panel dispatch
      chain = chain.then(function () {
        return Promise.race([handleOne(ev), new Promise(function (resolve) { setTimeout(resolve, 20000); })]);
      });
    });
    return chain;
  }
  function handleOne(ev) {
    return Promise.resolve().then(function () {
        if (ev.method === 'agent.ping') {
          var p = ev.params || {};
          return runPing(p.ping_type, p.ping_target).then(function (value) {
            return rpc('agent.pingResult', {
              task_id: p.ping_task_id,
              ping_type: p.ping_type,
              value: value,
              finished_at: new Date().toISOString(),
            }, 'ping-' + p.ping_task_id + '-' + Date.now());
          }).catch(function (e) {
            console.log('[komari-js] ping error: ' + e.message);
          });
        }
        if (ev.method === 'agent.exec') {
          return rpc('agent.taskResult', {
            task_id: (ev.params && ev.params.task_id) || '',
            result: 'Remote control is disabled.',
            exit_code: -1,
            finished_at: new Date().toISOString(),
          }, 'task-' + Date.now()).catch(function (e) {
            console.log('[komari-js] task error: ' + e.message);
          });
        }
        return null; // other methods: ignore (already acked)
      }).catch(function (e) {
        console.log('[komari-js] event error: ' + e.message);
      });
  }

  // ---- main loop ----
  function main() {
    // prime CPU sampler and net counters
    cpuUsage(); netStats();
    collectBasicInfo().then(function (info) {
      return rpc('agent.basicInfo', { info: info }, 'basic-info-' + Date.now());
    }).then(function () {
      console.log('[komari-js] basic info uploaded');
    }).catch(function (e) {
      console.log('[komari-js] basic info failed: ' + e.message);
    });
    setInterval(function () {
      collectBasicInfo().then(function (info) {
        return rpc('agent.basicInfo', { info: info }, 'basic-info-' + Date.now());
      }).catch(function () {});
    }, 5 * 60 * 1000);
    setInterval(function () {
      var report = collectReport();
      rpc('agent.report', { report: report, ack_event_ids: takeAcks() }, 'report-' + Date.now())
        .then(function (r) { return handleEvents(r.events); })
        .catch(function (e) {
          var now = Date.now();
          if (now - lastReportLog > 60000) { lastReportLog = now; console.log('[komari-js] report error: ' + e.message); }
        });
    }, 3000);
  }

  main();
})();
