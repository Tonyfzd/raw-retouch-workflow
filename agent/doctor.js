import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { servers } from './clients.js';

const {raw_retouch:s} = await servers(process.argv[2]);
const c = new Client({name:'raw-retouch-check',version:'1'});
try {
  await c.connect(new StdioClientTransport(s));
  const names = (await c.listTools()).tools.map(t=>t.name);
  for (const name of ['get_grade','make_contact_sheet','raw_contact_sheet','read_selection',
    'develop_raw','prepare_tiff','compare_photos']) {
    if (!names.includes(name)) throw Error('未发现工具 '+name);
  }
  if (s.env.RETOUCH_ZPROCESS === '1' && !['zprocess_check','zprocess_tiff'].every(n => names.includes(n)))
    throw Error('Z Process tools missing');
  if (s.env.RETOUCH_STUDIO === '1' && !['projects','selection','qa','trial'].every(op=>names.includes('studio_'+op)))
    throw Error('Studio tools missing');
  const answer = await c.callTool({name:'get_grade',arguments:{look:'natural'}});
  if (answer.isError || JSON.parse(answer.content[0].text).look.id!=='natural')
    throw Error('调色查询失败');
  const prompt = await c.getPrompt({name:'retouch_start',arguments:{client:'generic'}});
  if (!prompt.messages.length) throw Error('提示词不可用');
  console.log('本地 MCP 自检通过',names.join(', '));
} finally { await c.close(); }
