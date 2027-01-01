// Ceci 定制：从 URL #k= 取密钥，解密 p.bin（AES-256-GCM：iv‖密文‖tag），
// 包格式：4 字节头长度(LE) + JSON 头 + 顺序拼接的文件字节。没有密钥或解密失败 → 返回 null，页面按开源默认素材运行。
function b64url(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); }
export async function loadPrivate(binUrl = './p.bin?v=20261231c') {
  try {
    const m = /[#&]k=([A-Za-z0-9_-]{40,})/.exec(location.hash);
    if (!m) return null;
    const key = await crypto.subtle.importKey('raw', b64url(m[1]), 'AES-GCM', false, ['decrypt']);
    const buf = new Uint8Array(await (await fetch(binUrl, { cache: 'no-cache' })).arrayBuffer());
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.slice(0, 12) }, key, buf.slice(12)));
    const hl = new DataView(plain.buffer, 0, 4).getUint32(0, true);
    const head = JSON.parse(new TextDecoder().decode(plain.slice(4, 4 + hl)));
    let off = 4 + hl; const files = {};
    for (const f of head.files) { files[f.name] = URL.createObjectURL(new Blob([plain.slice(off, off + f.len)], { type: f.type })); off += f.len; }
    const photos = head.files.filter((f) => f.name.startsWith('photo_')).map((f) => files[f.name]);
    return { ...head.texts, files, photos };
  } catch (e) { console.warn('private bundle unavailable', e); return null; }
}
