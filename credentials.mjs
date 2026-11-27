import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const directory = path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'HTML Workbench');
const keyFile = path.join(directory, 'deepseek-key.dpapi');
const validKey = /^[\x21-\x7e]{1,512}$/;

function fail(message, status) {
  throw Object.assign(new Error(message), { status });
}

function runDpapi(script, input) {
  return new Promise((resolve, reject) => {
    const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference = 'Stop'; " + script], { windowsHide: true, timeout: 10000 },
      (error, stdout) => error ? reject(new Error('DPAPI failed')) : resolve(stdout.trim()));
    child.stdin.on('error', reject);
    child.stdin.end(input);
  });
}

export async function deepSeekKeyStatus() {
  if (process.platform === 'win32') {
    try {
      if ((await stat(keyFile)).isFile()) return { source: 'local' };
    } catch (error) {
      if (error.code !== 'ENOENT') fail('无法读取本地密钥设置。', 500);
    }
  }
  return { source: process.env.DEEPSEEK_API_KEY?.trim() ? 'environment' : 'none' };
}

export async function getDeepSeekKey() {
  if (process.platform === 'win32') {
    let encrypted;
    try { encrypted = await readFile(keyFile, 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') fail('无法读取本地密钥设置，请在设置中重新保存。', 500);
    }
    if (encrypted !== undefined) {
      let key;
      try {
        key = await runDpapi(`$null = [Reflection.Assembly]::LoadWithPartialName('System.Security');
          $cipher = [Convert]::FromBase64String([Console]::In.ReadToEnd());
          $plain = [Security.Cryptography.ProtectedData]::Unprotect($cipher, $null, 'CurrentUser');
          try { [Console]::Write([Text.Encoding]::UTF8.GetString($plain)) }
          finally { [Array]::Clear($plain, 0, $plain.Length) }`, encrypted);
      } catch { fail('无法解密已保存的 DeepSeek API Key，请在设置中重新保存。', 500); }
      if (!validKey.test(key)) fail('本地 DeepSeek API Key 无效，请在设置中重新保存。', 500);
      return key;
    }
  }
  return process.env.DEEPSEEK_API_KEY?.trim();
}

export async function setDeepSeekKey(value) {
  if (process.platform !== 'win32') fail('本地密钥保存仅支持 Windows，可从启动环境读取。', 400);
  if (value === null) {
    try { await rm(keyFile, { force: true }); }
    catch { fail('无法清除本地密钥。', 500); }
    return deepSeekKeyStatus();
  }
  const key = typeof value === 'string' ? value.trim() : '';
  if (!validKey.test(key)) fail('请输入有效格式的 DeepSeek API Key。', 400);
  const temp = path.join(directory, randomUUID() + '.tmp');
  try {
    const encrypted = await runDpapi(`$null = [Reflection.Assembly]::LoadWithPartialName('System.Security');
      $plain = [Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd());
      try {
        $cipher = [Security.Cryptography.ProtectedData]::Protect($plain, $null, 'CurrentUser');
        [Console]::Write([Convert]::ToBase64String($cipher))
      } finally { [Array]::Clear($plain, 0, $plain.Length) }`, key);
    if (!encrypted) throw new Error('Empty encrypted key');
    await mkdir(directory, { recursive: true });
    await writeFile(temp, encrypted, { flag: 'wx' });
    await rename(temp, keyFile);
  } catch {
    fail('无法加密保存 DeepSeek API Key。', 500);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
  return deepSeekKeyStatus();
}
