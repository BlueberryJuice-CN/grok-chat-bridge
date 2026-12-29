#!/usr/bin/env node
'use strict';

/**
 * 模拟本机 Agent HUD.exe --mcp stdio server（仅用于离线单测）。
 * 从环境变量 MOCK_HUD_DIR 读取：
 *  - state.json：{ sessions: [...] }
 *  - send_reply.json（可选）：send_message 返回体，默认 { delivered: true }
 * 把收到的 send_message 追加写入 MOCK_HUD_DIR/sent.jsonl。
 */

const fs = require('fs');
const path = require('path');

const DIR = process.env.MOCK_HUD_DIR || process.cwd();
let buf = '';

function readJson(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DIR, name), 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  const lines = buf.split(/\r?\n/);
  buf = lines.pop();
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    let msg;
    try { msg = JSON.parse(t); } catch (e) { continue; }
    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-agent-hud', version: '0.0.1' }
        }
      });
    } else if (msg.method === 'tools/call') {
      const name = msg.params && msg.params.name;
      const args = (msg.params && msg.params.arguments) || {};
      if (name === 'list_sessions') {
        fs.appendFileSync(path.join(DIR, 'list_calls.jsonl'), JSON.stringify({ at: new Date().toISOString() }) + '\n');
        const st = readJson('state.json', { sessions: [] });
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify(st) }] }
        });
      } else if (name === 'send_message') {
        fs.appendFileSync(path.join(DIR, 'sent.jsonl'), JSON.stringify({ at: new Date().toISOString(), args }) + '\n');
        const reply = readJson('send_reply.json', { delivered: true });
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: JSON.stringify(reply) }] }
        });
      } else {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: 'unknown tool: ' + name }
        });
      }
    }
  }
});

process.stdin.on('end', () => process.exit(0));
