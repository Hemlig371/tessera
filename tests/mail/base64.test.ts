import {expect,it} from 'vitest';
import {b64,un64} from '../../src/core/folder-sync';

it.each([false,true])('matches browser Base64 semantics (force fallback %s)',fallback=>{
  const methods=[ [Uint8Array,'fromBase64'],[Uint8Array.prototype,'toBase64'] ] as const;
  const descriptors=methods.map(([obj,key])=>Object.getOwnPropertyDescriptor(obj,key));
  try{
    if(fallback)for(const [obj,key] of methods)Reflect.deleteProperty(obj,key);
    const bytes=Uint8Array.from({length:16389},(_,i)=>i).subarray(1,16386);
    expect(b64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
    expect(un64(b64(bytes))).toEqual(bytes);
    for(const text of ['','YQ',' YQ==\n','YR==','//8='])expect(b64(un64(text))).toBe(btoa(atob(text)));
    for(const text of ['A','YQ=','YQ===','YQ==A','-_','☃']){
      expect(()=>un64(text)).toThrow(expect.objectContaining({name:'InvalidCharacterError'}));
    }
  }finally{
    methods.forEach(([obj,key],i)=>{if(descriptors[i])Object.defineProperty(obj,key,descriptors[i]);});
  }
});
