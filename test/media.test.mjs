import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  ITEM_TYPE,
  UPLOAD_MEDIA_TYPE,
  cipherSize,
  decryptAesEcb,
  downloadMedia,
  encodeAesKeyForSend,
  encryptAesEcb,
  extractMediaRefs,
  parseAesKey,
  resolveCdnDownloadUrl,
  resolveCdnUploadUrl,
  uploadMedia,
} from '../src/media.mjs';

test('media: AES-128-ECB PKCS7 round-trip and cipherSize across block boundaries', () => {
  const key = randomBytes(16);
  for (const len of [1, 15, 16, 17, 31, 32, 100]) {
    const plain = randomBytes(len);
    const enc = encryptAesEcb(plain, key);
    assert.equal(enc.length, cipherSize(len));
    assert.equal(enc.length % 16, 0);
    const dec = decryptAesEcb(enc, key);
    assert.deepEqual(dec, plain);
  }
});

test('media: parseAesKey supports raw 16B base64, 32-char hex base64, and raw 32-char hex', () => {
  const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const hex = key.toString('hex');
  const b64Raw = key.toString('base64');
  const b64HexAscii = encodeAesKeyForSend(hex);

  assert.deepEqual(parseAesKey(hex), key);
  assert.deepEqual(parseAesKey(b64Raw), key);
  assert.deepEqual(parseAesKey(b64HexAscii), key);
  assert.throws(() => parseAesKey('not-a-valid-key'), /invalid_aes_key/);
  assert.throws(() => parseAesKey(''), /missing_aes_key/);
});

test('media accepts only provider URLs without embedded user information or fragments',()=>{
  const host='novac2c.cdn.weixin.qq.com';
  const plain='https://'+host+'/c2c/download?encrypted_query_param=opaque';
  assert.equal(resolveCdnDownloadUrl({media:{full_url:plain}}),plain);
  for(const value of ['https://synthetic:placeholder@'+host+'/c2c/download',plain+'#ignored-fragment']){
    assert.throws(()=>resolveCdnDownloadUrl({media:{full_url:value}}),/missing_encrypt_query_param/);
    assert.throws(()=>resolveCdnUploadUrl({upload_full_url:value}),/missing_upload_param/);
    assert.match(resolveCdnDownloadUrl({media:{full_url:value,encrypt_query_param:'known opaque fixture'}}),/encrypted_query_param=known%20opaque%20fixture$/);
    assert.match(resolveCdnUploadUrl({upload_full_url:value,upload_param:'known opaque fixture',filekey:'synthetic'}),/encrypted_query_param=known%20opaque%20fixture&filekey=synthetic$/);
    assert.throws(()=>resolveCdnDownloadUrl({media:{full_url:value},allowAnyHost:true}),/missing_encrypt_query_param/);
  }
});

test('media: uploadMedia encrypts image/file/video with distinct media_type enums and verifies ciphertext', async () => {
  const cases = [
    { kind: 'image', expectedMediaType: UPLOAD_MEDIA_TYPE.IMAGE, expectedItemType: ITEM_TYPE.IMAGE, field: 'image_item' },
    { kind: 'video', expectedMediaType: UPLOAD_MEDIA_TYPE.VIDEO, expectedItemType: ITEM_TYPE.VIDEO, field: 'video_item' },
    { kind: 'file', expectedMediaType: UPLOAD_MEDIA_TYPE.FILE, expectedItemType: ITEM_TYPE.FILE, field: 'file_item' },
  ];

  for (const c of cases) {
    const plain = Buffer.from(`hello-${c.kind}-payload-1234567890`);
    let uploadReq = null;
    let cdnPostedBody = null;
    let cdnUrl = '';

    const res = await uploadMedia({
      kind: c.kind,
      buffer: plain,
      fileName: `sample.${c.kind === 'file' ? 'pdf' : (c.kind === 'video' ? 'mp4' : 'png')}`,
      toUserId: 'owner-1',
      playLength: c.kind === 'video' ? 12000 : undefined,
      requestUploadUrl: async (payload) => {
        uploadReq = payload;
        return { upload_param: 'UP_PARAM_123' };
      },
      fetchImpl: async (url, opts) => {
        cdnUrl = String(url);
        cdnPostedBody = opts.body;
        assert.equal(opts.method, 'POST');
        assert.equal(opts.headers['content-type'], 'application/octet-stream');
        return {
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'x-encrypted-param' ? 'DL_PARAM_XYZ' : null) },
        };
      },
    });

    assert.equal(uploadReq.media_type, c.expectedMediaType);
    assert.equal(uploadReq.rawsize, plain.length);
    assert.equal(uploadReq.filesize, cipherSize(plain.length));
    assert.equal(uploadReq.rawfilemd5, createHash('md5').update(plain).digest('hex'));
    assert.equal(uploadReq.no_need_thumb, true);
    assert.ok(cdnUrl.startsWith('https://novac2c.cdn.weixin.qq.com/c2c/upload?'));
    assert.ok(cdnUrl.includes('encrypted_query_param=UP_PARAM_123'));

    // Verify CDN received valid AES-128-ECB ciphertext decryptable with returned media.aes_key.
    const item = res.item;
    assert.equal(item.type, c.expectedItemType);
    const sub = item[c.field];
    assert.equal(sub.media.encrypt_query_param, 'DL_PARAM_XYZ');
    assert.equal(sub.media.encrypt_type, 1);
    const decrypted = decryptAesEcb(cdnPostedBody, parseAesKey(sub.media.aes_key));
    assert.deepEqual(decrypted, plain);
  }
});

test('media: uploadMedia rejects voice and retries 5xx but aborts on 4xx', async () => {
  await assert.rejects(
    () => uploadMedia({
      kind: 'voice',
      buffer: Buffer.from('audio'),
      toUserId: 'u1',
      requestUploadUrl: async () => ({ upload_param: 'x' }),
    }),
    /voice_not_supported/,
  );

  // 503 then 200 succeeds on retry
  let attempts = 0;
  const ok = await uploadMedia({
    kind: 'image',
    buffer: Buffer.from('img'),
    toUserId: 'u1',
    baseDelayMs: 1,
    sleep: async () => {},
    requestUploadUrl: async () => ({ upload_param: 'p' }),
    fetchImpl: async () => {
      attempts++;
      if (attempts === 1) return { status: 503, headers: { get: () => null } };
      return { status: 200, headers: { get: (k) => (k === 'x-encrypted-param' ? 'OK_PARAM' : null) } };
    },
  });
  assert.equal(attempts, 2);
  assert.equal(ok.encrypt_query_param, 'OK_PARAM');

  // 403 aborts immediately without retry
  let badAttempts = 0;
  await assert.rejects(
    () => uploadMedia({
      kind: 'image',
      buffer: Buffer.from('img'),
      toUserId: 'u1',
      baseDelayMs: 1,
      sleep: async () => {},
      requestUploadUrl: async () => ({ upload_param: 'p' }),
      fetchImpl: async () => {
        badAttempts++;
        return { status: 403, headers: { get: () => null } };
      },
    }),
    /cdn_upload_http_403/,
  );
  assert.equal(badAttempts, 1);
});

test('media: downloadMedia supports HTTP Range resume (206), decrypts, and writes 0600 file', async () => {
  const key = randomBytes(16);
  const plain = Buffer.from('This is a longer media file that will be split across two Range chunks!');
  const cipher = encryptAesEcb(plain, key);
  const splitAt = Math.floor(cipher.length / 2);
  const seenRanges = [];

  const dir = mkdtempSync(join(tmpdir(), 'media-dl-'));
  const savePath = join(dir, 'recovered.txt');

  let calls = 0;
  const res = await downloadMedia({
    media: {
      encrypt_query_param: 'ENC_DL_1',
      aes_key: encodeAesKeyForSend(key.toString('hex')),
    },
    kind: 'file',
    fileName: 'recovered.txt',
    savePath,
    baseDelayMs: 1,
    sleep: async () => {},
    fetchImpl: async (url, opts) => {
      calls++;
      seenRanges.push(opts.headers?.Range || null);
      assert.ok(String(url).includes('https://novac2c.cdn.weixin.qq.com/c2c/download?'));
      if (calls === 1) {
        // First response truncated before content-length
        return {
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(cipher.length) : null) },
          arrayBuffer: async () => cipher.subarray(0, splitAt),
        };
      }
      // Second response completes via 206 Partial Content
      return {
        status: 206,
        headers: {
          get: (k) => (k.toLowerCase() === 'content-range'
            ? `bytes ${splitAt}-${cipher.length - 1}/${cipher.length}`
            : null),
        },
        arrayBuffer: async () => cipher.subarray(splitAt),
      };
    },
  });

  assert.equal(calls, 2);
  assert.deepEqual(seenRanges, [null, `bytes=${splitAt}-`]);
  assert.deepEqual(res.buffer, plain);
  assert.deepEqual(readFileSync(savePath), plain);
  if (process.platform !== 'win32') {
    assert.equal(statSync(savePath).mode & 0o777, 0o600);
  }
});

test('media restarts at byte zero when an encrypted CDN object changes between ranges', async()=>{
  const key=Buffer.alloc(16,6), first=Buffer.alloc(36,65), latest=Buffer.alloc(36,66);
  const old=encryptAesEcb(first,key), current=encryptAesEcb(latest,key), part=16, calls=[];
  const result=await downloadMedia({
    media:{encrypt_query_param:'offline-versioned-range',aes_key:key.toString('hex')},
    sleep:async()=>{},maxAttempts:3,
    fetchImpl:async(_url,{headers})=>{
      calls.push([headers.Range??null,headers['If-Range']??null]);
      if(calls.length===1)return new Response(old.subarray(0,part),{status:206,headers:{etag:'"first"','content-range':'bytes 0-15/'+old.length}});
      if(calls.length===2)return new Response(current.subarray(part),{status:206,headers:{etag:'"updated"','content-range':'bytes 16-'+(current.length-1)+'/'+current.length}});
      return new Response(current,{status:200,headers:{etag:'"updated"','content-length':String(current.length)}});
    },
  });
  assert.deepEqual(calls,[[null,null],['bytes=16-','"first"'],[null,null]]);
  assert.deepEqual(result.buffer,latest);
});

test('media: extractMediaRefs finds image, file, and video attachments', () => {
  const refs = extractMediaRefs([
    { type: 1, text_item: { text: 'look' } },
    { type: 2, image_item: { media: { encrypt_query_param: 'p1', aes_key: 'k1' }, mid_size: 100 } },
    { type: 4, file_item: { media: { encrypt_query_param: 'p2', aes_key: 'k2' }, file_name: 'a.pdf', len: '2048' } },
    { type: 5, video_item: { media: { encrypt_query_param: 'p3', aes_key: 'k3' }, video_size: 4096 } },
  ]);
  assert.equal(refs.length, 3);
  assert.deepEqual(refs.map((r) => r.kind), ['image', 'file', 'video']);
  assert.equal(refs[1].file_name, 'a.pdf');
  assert.equal(refs[1].size, 2048);
});

test('media rejects a partial body whose byte count contradicts Content-Range', async () => {
  const key=Buffer.alloc(16,5);
  const cipher=encryptAesEcb(Buffer.from('synthetic little file'),key);
  await assert.rejects(downloadMedia({
    media:{encrypt_query_param:'offline-range',aes_key:key.toString('hex')},
    maxAttempts:1,
    fetchImpl:async()=>new Response(cipher,{status:206,headers:{'content-range':'bytes 0-0/'+cipher.length}}),
  }),/cdn_download_invalid_range/);
});

test('media stops reading an unbounded response at its encrypted byte limit', async () => {
  const key=Buffer.alloc(16,2);
  let produced=0,cancelled=false,fetches=0;
  const body=new ReadableStream({
    pull(controller) {
      if (produced===12) controller.close();
      else {
        produced++;
        controller.enqueue(new Uint8Array(8));
      }
    },
    cancel() { cancelled=true; },
  });
  await assert.rejects(downloadMedia({
    media:{encrypt_query_param:'offline-capped',aes_key:key.toString('hex')},
    maxBytes:16,
    fetchImpl:async()=>{fetches++;return new Response(body);},
  }),/media_download_too_large:/);
  assert.equal(fetches,1,'do not retry an oversized response');
  assert.equal(cancelled,true,'abort the oversized response even without Content-Length');
  assert.ok(produced<12,'avoid reading all bytes before enforcing the cap');
});

test('media keeps a valid streamed response exactly at the limit', async () => {
  const key=Buffer.alloc(16,2);
  const plain=Buffer.from('small offline fixture');
  const cipher=encryptAesEcb(plain,key);
  const body=new ReadableStream({
    start(controller) {
      controller.enqueue(cipher.subarray(0,7));
      controller.enqueue(cipher.subarray(7));
      controller.close();
    },
  });
  const result=await downloadMedia({
    media:{encrypt_query_param:'offline-capped',aes_key:key.toString('hex')},
    maxBytes:cipher.length,
    fetchImpl:async()=>new Response(body),
  });
  assert.deepEqual(result.buffer,plain);
});

test('media discards a response whose declared length is already too large', async () => {
  const key=Buffer.alloc(16,2);
  let cancelled=false;
  const body=new ReadableStream({cancel(){cancelled=true;}});
  await assert.rejects(downloadMedia({
    media:{encrypt_query_param:'offline-capped',aes_key:key.toString('hex')},
    maxBytes:16,
    fetchImpl:async()=>new Response(body,{headers:{'content-length':'80'}}),
  }),/media_download_too_large:80>16/);
  assert.equal(cancelled,true);
});

test('media download stops on a synthetic redirect without retry or revealing the location',async()=>{
  const requests=[];
  await assert.rejects(downloadMedia({kind:'file',media:{encrypt_query_param:'fixture-media'},aeskey:'abcd'.repeat(8),
    fetchImpl:async(_url,opts)=>{
      requests.push(opts.redirect);
      return new Response(null,{status:307,headers:{location:'/fixture-no-follow-location'}});
    },
    maxAttempts:3,sleep:async()=>{},
  }),{message:'cdn_redirect_refused'});
  assert.deepEqual(requests,['manual']);
});

test('Webhook attachment root rejects a directory link resolving outside before reading its fixture file',async t=>{
  const parent=realpathSync(tmpdir());
  const root=mkdtempSync(join(parent,'webhook-output-link-'));
  t.after(()=>{assert.equal(dirname(realpathSync(root)),parent);rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:30});});
  const allowed=join(root,'allowed'), other=join(root,'other');
  mkdirSync(allowed); mkdirSync(other);
  writeFileSync(join(other,'synthetic.txt'),'outside-only test content');
  try { symlinkSync(other,join(allowed,'linked'),process.platform==='win32'?'junction':'dir'); }
  catch(error){ if(['EPERM','EACCES','ENOSYS'].includes(error.code)){ t.skip('directory links unavailable'); return; } throw error; }
  let requested=false;
  await assert.rejects(uploadMedia({kind:'file',filePath:'linked/synthetic.txt',sourceRoot:realpathSync(allowed),
    toUserId:'offline-owner',async requestUploadUrl(){requested=true;throw new Error('unexpected upload');},
  }),{message:'webhook_output_refused'});
  assert.equal(requested,false);
});
