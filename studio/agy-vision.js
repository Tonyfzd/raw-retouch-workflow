import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {once} from 'node:events'

// A single short-lived ACP session, without filesystem, terminal or MCP capabilities.
// Only final assistant text is consumed. Never forward tool requests to the host.
export async function agyVision(launch,options,prompt,image){
  const {cwd,env,signal}=options
  signal?.throwIfAborted()
  const child=spawn(launch.bin,[...launch.prefix,'acp','--stdio','--sandbox',
    '--include-default-customizations=false','--disable-telemetry'],{cwd,env,windowsHide:true})
  const exit=once(child,'close').catch(()=>[])
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity})
  let failure,bytes=0
  const stop=error=>{failure??=error;child.kill();lines.close()}
  const cancel=()=>stop(Error('Cancelled'))
  const timer=setTimeout(()=>stop(Error('Antigravity ACP timeout')),options.timeout)
  signal?.addEventListener('abort',cancel,{once:true})
  child.stderr.resume()
  child.stdin.on('error',()=>stop(Error('Antigravity ACP input failed')))
  child.stdout.on('data',chunk=>{
    bytes+=chunk.length
    if(bytes>1024*1024)stop(Error('Antigravity ACP response too large'))
  })
  const send=msg=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n')
  const stream=lines[Symbol.asyncIterator]()
  let id=0,sessionId,text=''
  async function rpc(method,params){
    send({id:++id,method,params})
    while(!failure){
      const {value,done}=await stream.next()
      if(done)break
      if(!value.trim())continue
      const msg=JSON.parse(value)
      if(msg.method){
        if(msg.id!=null){
          send({id:msg.id,error:{code:-32601,message:'Unsupported client operation'}})
          throw Error('Antigravity requested a client operation')
        }
        if(msg.method!=='session/update'||msg.params?.sessionId!==sessionId)continue
        const update=msg.params.update
        if(update?.sessionUpdate==='tool_call')throw Error('Tool calls are disabled for grading')
        if(method==='session/prompt'&&update?.sessionUpdate==='agent_message_chunk'&&update.content?.type==='text'){
          text+=update.content.text
          if(text.length>8192)throw Error('Antigravity output too long')
        }
        continue
      }
      if(msg.id!==id||msg.error)throw Error('Antigravity ACP failed at '+method)
      return msg.result
    }
    throw failure||Error('Antigravity ACP exited early')
  }
  try{
    const info=await rpc('initialize',{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'ShibaRAW',version:'2.2'}})
    const ready=info?.protocolVersion===1&&info.agentCapabilities?.promptCapabilities?.image===true
    if(!prompt)return {ready}
    if(!ready||!image)throw Error('Antigravity image input unavailable')
    const session=await rpc('session/new',{cwd,mcpServers:[]})
    sessionId=session?.sessionId
    if(!sessionId)throw Error('No Antigravity session')
    if(session.modes?.currentModeId!=='plan')await rpc('session/set_mode',{sessionId,modeId:'plan'})
    const result=await rpc('session/prompt',{sessionId,prompt:[
      {type:'text',text:prompt},
      {type:'image',mimeType:'image/jpeg',data:image.toString('base64')}
    ]})
    if(result?.stopReason!=='end_turn'||!text.trim())throw Error('Incomplete Antigravity response')
    return text
  }finally{
    clearTimeout(timer)
    signal?.removeEventListener('abort',cancel)
    lines.close()
    child.stdin.end()
    const kill=setTimeout(()=>child.kill(),1500)
    kill.unref?.()
    await exit
    clearTimeout(kill)
  }
}
