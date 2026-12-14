import {createHash} from 'node:crypto';
// Workers 运行时有 crypto.DigestStream（一个 WritableStream + digest Promise）。
// Node 没有，这里注入同形状的实现：流式上传分支在测试里跑的是真实代码，
// 而不是「测试走 A 路、线上走 B 路」的假覆盖。
if (typeof globalThis.DigestStream !== 'function') {
  globalThis.DigestStream = class DigestStream extends WritableStream {
    constructor(algorithm = 'SHA-256') {
      const hash = createHash(String(algorithm).toLowerCase().replace('-', ''));
      let finish;
      const done = new Promise(resolve => { finish = resolve; });
      super({
        write: chunk => { hash.update(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)); },
        close: () => finish(new Uint8Array(hash.digest()).buffer),
      });
      this.digest = done;
    }
  };
}
// Workers 的 R2 只接受「长度已知」的流：请求体 / 响应体 / FixedLengthStream 的
// read 端。Node 没有 FixedLengthStream，这里注入同语义实现，让流式上传分支在测试
// 里跑的是真实代码路径；写入超过声明长度、或关闭时不足，都必须抛错。
if (typeof globalThis.FixedLengthStream !== 'function') {
  globalThis.FixedLengthStream = class FixedLengthStream {
    constructor(expectedLength) {
      const expected = Number(expectedLength);
      let written = 0;
      const stream = new TransformStream({
        transform(chunk, controller) {
          written += chunk.byteLength;
          if (written > expected) throw new Error(`FixedLengthStream: 写入超过声明长度 ${expected}`);
          controller.enqueue(chunk);
        },
        flush() {
          if (written !== expected) throw new Error(`FixedLengthStream: 实际 ${written} 字节与声明 ${expected} 不一致`);
        },
      });
      this.readable = stream.readable;
      this.writable = stream.writable;
    }
  };
}
export class MemoryR2 {
  items=new Map();gets=0;lists=0;readKeys=[];
  async put(key,data,options={}) {
    const previous=this.items.get(key),condition=options.onlyIf;
    if(condition?.etagMatches && previous?.etag!==condition.etagMatches)return null;
    if(condition?.etagDoesNotMatch==='*'&&previous)return null;
    const bytes=typeof data==='string'?new TextEncoder().encode(data):data instanceof ReadableStream?new Uint8Array(await new Response(data).arrayBuffer()):new Uint8Array(data);
    const digest=createHash('sha256').update(bytes).digest('hex');
    if(options.sha256 && options.sha256!==digest)throw new Error('put: The SHA-256 checksum did not match (10037)');
    // Stream consumption yields, so also apply the precondition at commit time.
    if(condition?.etagDoesNotMatch==='*'&&this.items.has(key))return null;
    const item={key,bytes,size:bytes.length,etag:digest,uploaded:new Date(),httpMetadata:options.httpMetadata||{},customMetadata:options.customMetadata||{},get body(){return new Response(bytes).body;},text:async()=>new TextDecoder().decode(bytes)};
    this.items.set(key,item);return item;
  }
  async get(key,options={}){
    this.gets++;this.readKeys.push(key);const item=this.items.get(key);if(!item)return null;
    const etag='"'+item.etag+'"';
    if(options.onlyIf?.get?.('If-None-Match')===etag){const {body,...metadata}=item;return metadata;}
    if(options.range){const {offset,length}=options.range,bytes=item.bytes.slice(offset,offset+length);return {...item,range:options.range,get body(){return new Response(bytes).body;}};}
    return item;
  }
  async head(key){return this.items.get(key)||null;}
  async delete(key){for(const value of Array.isArray(key)?key:[key])this.items.delete(value);}
  async list({prefix='',cursor,limit=1000}={}){this.lists++;const keys=[...this.items.keys()].filter(key=>key.startsWith(prefix)).sort(),start=Number(cursor||0);return {objects:keys.slice(start,start+limit).map(key=>{const x=this.items.get(key);return {key,size:x.size,etag:x.etag,uploaded:x.uploaded};}),truncated:start+limit<keys.length,cursor:String(start+limit)};}
}
