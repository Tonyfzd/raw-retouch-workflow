import sharp from 'sharp';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';

// Synthetic test scenes, rendered locally. Paired scenes differ in blur and noise.
export async function samples(dir){
  await mkdir(dir);
  const palettes=[
    ['#53668a','#f6aa70','#fce5af','#172331'],['#0c3740','#77aaa0','#e9d9ae','#08262a'],
    ['#725068','#e68671','#fdcf86','#302337'],['#142d4e','#647f9c','#bbccd2','#0b1f35'],
    ['#454a6d','#d19380','#efd4b7','#241f31'],['#597b86','#b5bc97','#fbdead','#15282c']
  ];
  const files=[];
  for(let n=0;n<6;n++){
    let state=n+131;
    const rand=()=>((state=Math.imul(1664525,state)+1013904223>>>0)/4294967296);
    const [top,mid,light,dark]=palettes[n], sun=260+rand()*830;
    let svg='<svg xmlns="http://www.w3.org/2000/svg" width="1350" height="900"><defs><linearGradient id="s" x2="0" y2="1">'+
      '<stop stop-color="'+top+'"/><stop offset=".56" stop-color="'+mid+'"/><stop offset="1" stop-color="'+light+'"/></linearGradient>'+
      '<radialGradient id="g"><stop stop-color="'+light+'" stop-opacity=".69"/><stop offset="1" stop-color="'+mid+'" stop-opacity="0"/></radialGradient></defs>'+
      '<rect fill="url(#s)" width="1350" height="900"/><circle fill="url(#g)" cx="'+sun+'" cy="348" r="420"/>'+
      '<circle fill="'+light+'" cx="'+sun+'" cy="348" r="'+(40+n*7)+'"/>';
    for(let l=0;l<7;l++){
      let path='M-5 915',tree='',v=0;
      const phase=rand()*10,phase2=rand()*8;
      for(let x=-4;x<=1356;x+=3){
        v=.94*v+(rand()-.5)*9;
        const y=390+69*l+102*Math.sin(phase+x/337)+43*Math.sin(phase2+x/139)+8*Math.cos(x/18)+v;
        path+=' L'+x+' '+Math.floor(y);
        if(l>3){
          const h=rand()*(l-3)*22;
          tree+='M'+(x-7)+' '+(y+12)+'l7 -'+(h+14)+'l7 '+(h+14)+'z';
        }
      }
      svg+='<path d="'+path+' L1356 915 Z '+tree+'" fill-rule="nonzero" fill="'+dark+'" opacity="'+(.11+l*.133)+'"/>';
    }
    for(let i=0;i<7;i++){
      const x=rand()*760+260,y=80+rand()*200;
      svg+='<path transform="translate('+x+' '+y+') scale('+(rand()+.3)+')" d="M-18 -6Q-4 -6 0 0 Q7 -9 19 -8 Q6 -6 0 5 Q-6 -3 -18 -6" fill="'+dark+'"/>';
    }
    const raw={width:1350,height:900,channels:3};
    const data=await sharp(Buffer.from(svg+'</svg>')).removeAlpha().raw().toBuffer();
    for(let i=0;i<data.length;i+=3){
      const v=(rand()+rand()-1)*14;
      for(let c=0;c<3;c++)data[i+c]=Math.max(0,Math.min(255,data[i+c]+v));
    }
    for(let b=0;b<2;b++){
      const name='RIDGE_'+String(101+n*2+b)+'.jpg',file=join(dir,name);
      const image=sharp(data,{raw});
      await (b===n%2?image:image.blur(3+n*.4)).jpeg({quality:96}).toFile(file);
      files.push({file,name});
    }
  }
  return files;
}
