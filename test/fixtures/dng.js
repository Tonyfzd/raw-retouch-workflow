// Minimal uncompressed 16-bit RGGB DNG for offline decoder tests.
export function dng({timestamp}={}) {
  const w = 240, h = 160, start = 1024;
  const b = Buffer.alloc(start+w*h*2);
  b.write('II'); b.writeUInt16LE(42,2); b.writeUInt32LE(8,4);
  let n=0, tail=512;
  function field(tag,type,items) {
    const size = [0,1,1,2,4,4,0,0,0,0,4][type];
    const i = 10+12*n++;
    b.writeUInt16LE(tag,i); b.writeUInt16LE(type,i+2);
    b.writeUInt32LE(type === 10 ? items.length/2 : items.length,i+4);
    let pos=i+8;
    if (size*items.length>4) {
      b.writeUInt32LE(tail,pos);
      pos=tail;
      tail+=size*items.length;
      tail+=tail%2;
    }
    for (const v of items) {
      if (type===10) b.writeInt32LE(v,pos);
      else b.writeUIntLE(v,pos,size);
      pos+=size;
    }
  }
  field(254,4,[0]); field(256,4,[w]); field(257,4,[h]); field(258,3,[16]);
  field(259,3,[1]); field(262,3,[32803]); field(271,2,Buffer.from('Test\0'));
  field(272,2,Buffer.from('Studio\0')); field(273,4,[start]); field(274,3,[1]);
  field(277,3,[1]); field(278,4,[h]); field(279,4,[w*h*2]); field(284,3,[1]);
  if(timestamp)field(306,2,Buffer.from(timestamp+'\0'));
  field(33421,3,[2,2]); field(33422,1,[0,1,1,2]);
  field(50706,1,[1,4,0,0]); field(50707,1,[1,1,0,0]);
  field(50708,2,Buffer.from('Test Studio\0')); field(50717,4,[65535]);
  field(50721,10,[1,1,0,1,0,1,0,1,1,1,0,1,0,1,0,1,1,1]);
  field(50778,3,[21]);
  b.writeUInt16LE(n,8);
  for(let i=0;i<w*h;i++) b.writeUInt16LE(2000+(i%w)*190,start+i*2);
  return b;
}
