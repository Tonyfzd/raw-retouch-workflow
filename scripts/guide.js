import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { index, grade, labels } from '../src/grade.js';

const { principles, fixes } = grade('natural',index.issues);
const looks = index.looks.map(x => grade(x.id).look);
const data = JSON.stringify({looks,problems:fixes,principles,labels}).replaceAll('<','\\u003c');
const template = await readFile(new URL('../views/guide.htm',import.meta.url),'utf8');
const dir = join(import.meta.dirname,'..','work');
await mkdir(dir,{recursive:true});
const page = join(dir,'grade.html');
await writeFile(page,template.replace('/*DATA*/',()=>data));
console.log(page);
