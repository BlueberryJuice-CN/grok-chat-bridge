'use strict';

/** 测试用极简 MCP stdio 客户端：拉起 mcp/server.js，发 JSON-RPC 请求。 */

const path = require('path');
const { spawn } = require('child_process');

class McpClient {
  constructor({ env, cwd, nodeBin }) {
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';
    this.stdout = '';
    this.proc = spawn(nodeBin || process.execPath, [path.join(__dirname, '..', 'mcp', 'server.js')], {
      cwd: cwd || path.join(__dirname, '..'),
      env: Object.assign({}, process.env, env || {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    let buf = '';
    this.proc.stdout.on('data', (d) => {
      const s = d.toString('utf8');
      this.stdout += s;
      buf += s;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch (e) { continue; }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          p.resolve(msg);
        }
      }
    });
    this.proc.stderr.on('data', (d) => { this.stderr += d.toString('utf8'); });
    this.proc.on('exit', (code) => {
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`mcp server exited code=${code} stderr=${this.stderr.slice(-500)}`));
      }
      this.pending.clear();
    });
  }

  request(method, params, timeoutMs = 30000) {
    const id = this.nextId++;
    const line = JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timeout: ${method} (${timeoutMs}ms) stderr=${this.stderr.slice(-500)}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(line);
    });
  }

  async initialize() {
    const res = await this.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test-client', version: '1.0' } });
    if (res.error) throw new Error('initialize failed: ' + JSON.stringify(res.error));
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return res.result;
  }

  async tool(name, args, timeoutMs = 120000) {
    const res = await this.request('tools/call', { name, arguments: args || {} }, timeoutMs);
    if (res.error) throw new Error(`tool ${name} rpc error: ${JSON.stringify(res.error)}`);
    const text = res.result && res.result.content && res.result.content[0] && res.result.content[0].text;
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
    if (res.result && res.result.isError) {
      const err = new Error(`tool ${name} error: ${data && data.error ? data.error : text}`);
      err.data = data;
      throw err;
    }
    return data;
  }

  close() {
    try { this.proc.stdin.end(); } catch (e) { /* ignore */ }
    setTimeout(() => { try { this.proc.kill(); } catch (e) { /* ignore */ } }, 300).unref();
  }
}

module.exports = { McpClient };
