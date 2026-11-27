import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'parse5';
import { editHtmlWithDeepSeek } from './deepseek.mjs';
import { deepSeekKeyStatus, getDeepSeekKey, setDeepSeekKey } from './credentials.mjs';

const appFolder = path.dirname(fileURLToPath(import.meta.url));
const token = randomUUID();
const htmlFile = /\.html?$/i;
const mime = {
  '.html': 'text/html', '.htm': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf',
  '.avif': 'image/avif', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav', '.vtt': 'text/vtt', '.csv': 'text/csv', '.txt': 'text/plain'
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
let activeFile;
let revision = 0;
let previewSource;
let saveQueue = Promise.resolve();

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

async function resolveAsset(name, workspace) {
  if (!workspace || typeof name !== 'string' || name.split('/').some(part =>
    !part || part.startsWith('.') || /[\\:\u0000]/.test(part) || part === 'node_modules')) {
    fail('文件路径无效。');
  }
  const target = await realpath(path.resolve(workspace, name));
  const relative = path.relative(workspace, target);
  if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)
    || relative.split(path.sep).some(part => part.startsWith('.') || part === 'node_modules')
    || !(await stat(target)).isFile()) fail('资源不在 HTML 文件所在目录中。', 403);
  return target;
}

async function openHtml(filename) {
  if (typeof filename !== 'string' || !htmlFile.test(filename)) fail('请选择 .html 或 .htm 文件。');
  const target = await realpath(path.resolve(filename));
  if (!htmlFile.test(target) || !(await stat(target)).isFile()) fail('请选择 .html 或 .htm 文件。');
  const file = await readHtml(target);
  activeFile = target;
  previewSource = undefined;
  revision++;
  return { ...file, revision };
}

async function readHtml(target) {
  const bytes = await readFile(target);
  return { ...decodeFile(bytes), name: path.basename(target), path: target, hash: hash(bytes) };
}

function pickFile() {
  if (process.platform !== 'win32') return '';
  return new Promise((resolve, reject) => {
    const script = `Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$picker = New-Object System.Windows.Forms.OpenFileDialog
$picker.Title = '打开 HTML 文件'
$picker.Filter = 'HTML (*.html;*.htm)|*.html;*.htm'
$picker.CheckFileExists = $true
$picker.Multiselect = $false
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
if ($picker.ShowDialog($owner) -eq 'OK') { [Console]::Write($picker.FileName) }
$owner.Dispose()
$picker.Dispose()`;
    execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { windowsHide: true },
      (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

function inspect(source, idAttribute) {
  const document = parse(source, { sourceCodeLocationInfo: true });
  const elements = [];
  const patches = [];
  let baseOffset;
  let fallbackBase = 0;
  function walk(node, parent = null) {
    const loc = node.sourceCodeLocation;
    if (node.nodeName === '#documentType' && loc) fallbackBase = loc.endOffset;
    if (node.tagName === 'html' && loc?.startTag) fallbackBase = loc.startTag.endOffset;
    if (['base', 'script'].includes(node.tagName) || (node.tagName === 'meta' && node.attrs.some(attr =>
      attr.name === 'http-equiv' && attr.value.toLowerCase().trim() === 'refresh'))) {
      if (loc) patches.push([loc.startOffset, loc.endOffset, '']);
      return;
    }
    if (node.tagName === 'head' && loc?.startTag) baseOffset = loc.startTag.endOffset;
    if (node.tagName && loc?.startTag && !['head', 'title', 'meta', 'style', 'link', 'script', 'template'].includes(node.tagName)) {
      const id = elements.length;
      const attrs = Object.fromEntries(node.attrs.map(attr => [attr.name, attr.value]));
      const children = node.childNodes || [];
      elements.push({
        id, parent, tag: node.tagName, attrs, attrLocations: loc.attrs || {},
        start: loc.startOffset, end: loc.endOffset, startTagEnd: loc.startTag.endOffset,
        endTagStart: loc.endTag?.startOffset,
        text: loc.endTag && children.every(child => child.nodeName === '#text')
          ? children.map(child => child.value).join('') : null
      });
      const offset = loc.startTag.startOffset + 1 + node.tagName.length;
      patches.push([offset, offset, ` ${idAttribute}="${id}"`]);
      parent = id;
    }
    for (const child of node.childNodes || []) walk(child, parent);
  }
  walk(document);
  return { patches, elements, baseOffset: baseOffset ?? fallbackBase };
}

function send(res, status, type, content, headers = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(content);
}
const json = (res, result, status = 200) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(result));

const assetServer = http.createServer(async (req, res) => {
  try {
    if (req.headers.host !== assetOrigin.slice(7) || req.method !== 'GET') fail('无效请求。', 403);
    const name = decodeURIComponent(new URL(req.url, assetOrigin).pathname.slice(1));
    const ext = path.extname(name).toLowerCase();
    if (!mime[ext]) fail('资源类型不可预览。', 404);
    const file = activeFile;
    if (!file) fail('请先打开 HTML 文件。', 404);
    const content = name === path.basename(file)
      ? (previewSource ?? await readFile(file))
      : await readFile(await resolveAsset(name, path.dirname(file)));
    const type = mime[ext];
    const charset = /^(?:text\/|application\/json)/.test(type) ? '; charset=utf-8' : '';
    send(res, 200, type + charset, content, { 'Access-Control-Allow-Origin': appOrigin });
  } catch (error) {
    send(res, error.status || 404, 'text/plain; charset=utf-8', '资源不可用');
  }
});

async function requestBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 32 * 1024 * 1024) fail('请求超过 32 MB。', 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    fail('请求格式错误。');
  }
}

function decodeFile(bytes) {
  const bom = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
  try {
    return { bom, source: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    fail('此文件不是有效的 UTF-8，编辑器已保留原文件。', 415);
  }
}

const appServer = http.createServer(async (req, res) => {
  try {
    if (req.headers.host !== appOrigin.slice(7)) fail('无效请求。', 403);
    const route = new URL(req.url, appOrigin).pathname;
    if (req.method === 'GET' && (route === '/vendor/prism.js' || /^\/icons\/[a-z-]+\.svg$/.test(route))) {
      const segments = route === '/vendor/prism.js'
        ? ['prismjs', 'prism.js']
        : ['@phosphor-icons', 'core', 'assets', 'regular', path.posix.basename(route)];
      const data = await readFile(path.join(appFolder, 'node_modules', ...segments));
      return send(res, 200, mime[path.extname(route)], data);
    }
    if (req.method === 'GET' && ['/', '/app.js', '/app.css'].includes(route)) {
      const filename = route === '/' ? 'index.html' : route.slice(1);
      const data = await readFile(path.join(appFolder, 'public', filename), 'utf8');
      return send(res, 200, mime[path.extname(filename)] + '; charset=utf-8', data.replaceAll('__APP_TOKEN__', token),
        { 'X-Frame-Options': 'DENY' });
    }
    if (!route.startsWith('/api/') || req.method !== 'POST' || req.headers['x-editor-token'] !== token
      || req.headers.origin !== appOrigin) fail('无效请求。', 403);
    const data = await requestBody(req);
    if (route === '/api/settings') {
      return json(res, Object.hasOwn(data, 'deepSeekKey')
        ? await setDeepSeekKey(data.deepSeekKey)
        : await deepSeekKeyStatus());
    }
    if (route === '/api/current') {
      const current = activeFile;
      const version = revision;
      const file = current ? await readHtml(current) : null;
      return json(res, { file: file && { ...file, revision: version } });
    }
    if (route === '/api/open' || route === '/api/picker') {
      const filename = route === '/api/picker' ? await pickFile() : data.path;
      return json(res, { file: filename ? await openHtml(filename) : null });
    }
    if (!activeFile || data.revision !== revision) fail('当前文件已切换，请重新打开文件。', 409);
    if (route === '/api/ai-edit') {
      const controller = new AbortController();
      const abort = () => controller.abort();
      res.once('close', abort);
      try {
        const code = await editHtmlWithDeepSeek(data, await getDeepSeekKey(), controller.signal);
        if (data.revision !== revision) fail('当前文件已切换，请重新发起 AI 修改。', 409);
        return json(res, { code });
      } finally {
        res.off('close', abort);
      }
    }
    if (route === '/api/preview') {
      if (typeof data.source !== 'string') fail('预览数据无效。');
      previewSource = data.source;
      const idAttribute = 'data-editor-' + randomUUID();
      const { patches, elements, baseOffset } = inspect(data.source, idAttribute);
      const url = new URL(encodeURIComponent(path.basename(activeFile)), assetOrigin);
      const base = `<base href="${url.href}">`;
      const visual = [...patches, [baseOffset, baseOffset, base]]
        .sort((a, b) => b[0] - a[0]).reduce((source, [start, end, content]) =>
          source.slice(0, start) + content + source.slice(end), data.source);
      return json(res, { visual, interactive: url.href, elements, idAttribute });
    }
    if (route === '/api/save') {
      if (typeof data.source !== 'string') fail('文件内容无效。');
      const target = activeFile;
      const save = saveQueue.then(async () => {
        if (data.revision !== revision) fail('当前文件已切换，请重新打开文件。', 409);
        const current = await readFile(target);
        if (hash(current) !== data.hash) fail('文件已被其他程序修改。请先下载当前副本，再重新打开原文件。', 409);
        const bytes = Buffer.from((decodeFile(current).bom ? '\ufeff' : '') + data.source);
        const temp = path.join(path.dirname(target), '.editor-' + randomUUID() + '.tmp');
        try {
          await writeFile(temp, bytes, { flag: 'wx' });
          if (hash(await readFile(target)) !== data.hash) fail('文件在保存期间被其他程序修改。', 409);
          await rename(temp, target);
        } finally {
          await unlink(temp).catch(() => {});
        }
        return { hash: hash(bytes) };
      });
      saveQueue = save.catch(() => {});
      return json(res, await save);
    }
    fail('接口不存在。', 404);
  } catch (error) {
    json(res, { error: error.status ? error.message : '操作失败，请检查文件路径和访问权限。' }, error.status || 500);
  }
});

if (process.argv[2]) await openHtml(process.argv[2]);
async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return 'http://127.0.0.1:' + server.address().port;
}
const assetOrigin = await listen(assetServer);
const appOrigin = await listen(appServer);
console.log('HTML Workbench: ' + appOrigin);
if (!process.env.HTML_WORKBENCH_NO_BROWSER && process.platform === 'win32') {
  spawn('rundll32.exe', ['url.dll,FileProtocolHandler', appOrigin], { windowsHide: true, stdio: 'ignore' })
    .on('error', () => {}).unref();
}
