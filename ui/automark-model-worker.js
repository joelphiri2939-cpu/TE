import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';

const MODEL_ID='onnx-community/Qwen2.5-0.5B-Instruct';
let generator=null,runtime=null,loadPromise=null;
env.allowRemoteModels=true;
env.allowLocalModels=false;
env.useBrowserCache=true;
env.useWasmCache=true;
env.cacheKey='teachmate-automark-qwen25-05b-v1';

function extractMarkingJSON(raw,maxMarks){
  const text=String(raw||'').trim();
  let parsed=null;
  try{parsed=JSON.parse(text);}catch(e){
    const start=text.indexOf('{'),end=text.lastIndexOf('}');
    if(start>=0&&end>start){try{parsed=JSON.parse(text.slice(start,end+1));}catch(ignore){}}
  }
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return {valid:false,raw:text,reason:'The model did not return valid JSON marking data.'};
  const score=Number(parsed.score),max=Number(parsed.max_score);
  if(!Number.isFinite(score)||!Number.isFinite(max)||max!==maxMarks||score<0||score>maxMarks)return {valid:false,raw:text,reason:'The model returned missing or invalid score fields. No mark has been accepted.'};
  if(typeof parsed.rationale!=='string'||!parsed.rationale.trim())return {valid:false,raw:text,reason:'The model did not explain its marking decision. No mark has been accepted.'};
  return {valid:true,result:{score,max_score:maxMarks,rationale:parsed.rationale,evidence:typeof parsed.evidence==='string'?parsed.evidence:'',needs_teacher_review:parsed.needs_teacher_review!==false,flags:Array.isArray(parsed.flags)?parsed.flags:[]}};
}
const WASM={device:'wasm',dtype:'q4',approximateModelSize:'786 MB'};
const GPU={device:'webgpu',dtype:'q4f16',approximateModelSize:'483 MB'};
function needCpuConsent(reason){const e=new Error(reason);e.fallback=true;return e;}
// Probe the real GPU adapter. q4f16 needs the shader-f16 feature; many phone GPUs lack it.
// CPU mode uses a different (larger) file, so it is never chosen silently: the page must ask first.
async function chooseRuntime(force){
  if(force==='wasm')return {...WASM};
  try{
    if(typeof navigator==='undefined'||!navigator.gpu)throw needCpuConsent('WebGPU is not available on this device.');
    const adapter=await navigator.gpu.requestAdapter();
    if(!adapter)throw needCpuConsent('No usable GPU adapter was found.');
    if(!adapter.features.has('shader-f16'))throw needCpuConsent('This GPU does not support the 16-bit shaders the small model file needs.');
    return {...GPU};
  }catch(e){if(e&&e.fallback)throw e;throw needCpuConsent('The WebGPU check failed.');}
}
self.onmessage=async(event)=>{
  const message=event.data||{};
  try{
    if(message.type==='load'){
      if(generator){self.postMessage({type:'loaded',runtime});return;}
      if(loadPromise){await loadPromise;self.postMessage({type:'loaded',runtime});return;}
      loadPromise=(async()=>{
        runtime=await chooseRuntime(message.forceDevice);
        self.postMessage({type:'status',message:'Checking the browser cache for '+MODEL_ID+' ('+runtime.device.toUpperCase()+', '+runtime.approximateModelSize+'). Only files not already cached are downloaded.'});
        const g=await pipeline('text-generation',MODEL_ID,{device:runtime.device,dtype:runtime.dtype,progress_callback:(progress)=>{
          const safe={status:progress.status||'',name:progress.name||'',file:progress.file||'',progress:Number.isFinite(progress.progress)?progress.progress:null,loaded:Number.isFinite(progress.loaded)?progress.loaded:null,total:Number.isFinite(progress.total)?progress.total:null};
          self.postMessage({type:'progress',progress:safe});
        }});
        if(runtime.device==='webgpu'){
          // Warm-up: GPU failures such as the OrtRun/validation error only appear on the first real run.
          try{await g([{role:'user',content:'Hi'}],{max_new_tokens:1,do_sample:false});}
          catch(e){try{await g.dispose?.();}catch(_){}throw needCpuConsent('A GPU test run failed on this device ('+String(e&&e.message||e).slice(0,100)+').');}
        }
        return g;
      })();
      generator=await loadPromise;loadPromise=null;
      self.postMessage({type:'loaded',runtime});return;
    }
    if(message.type==='grade'){
      if(!generator)throw new Error('Load the model before running a marking test.');
      const {subject,level,question,maxMarks,markingGuide,studentAnswer}=message.payload||{};
      const maximum=Number(maxMarks);
      if(!Number.isFinite(maximum)||maximum<0||maximum>100)throw new Error('Maximum marks must be between 0 and 100.');
      if(!String(question||'').trim()||!String(markingGuide||'').trim())throw new Error('Enter both the question and teacher marking guide.');
      if(!String(studentAnswer||'').trim()){
        self.postMessage({type:'result',text:JSON.stringify({score:0,max_score:maximum,rationale:'The pupil answer is blank.',evidence:'No answer supplied.',needs_teacher_review:false,flags:['blank_answer']},null,2),runtime});return;
      }
      const system=[
        'You are a careful school examination marking assistant. Mark ONE pupil answer using ONLY the supplied teacher marking guide.',
        'Identify each distinct marking point satisfied by the pupil. Award marks only for points supported by the answer. Accept equivalent wording.',
        'Do not confuse the subject name with the answer. Do not output subject names, class labels, or unrelated lists.',
        'For this question, judge the meaning, not exact wording. Do not add facts the pupil did not state.',
        'Return exactly one JSON object and nothing else. Do not write Markdown fences or repeat the question.',
        'Required JSON keys: score (number), max_score (number), rationale (string), evidence (string), needs_teacher_review (boolean), flags (array of strings).',
        'The score must be between 0 and max_score. max_score must equal the supplied maximum.'
      ].join(' ');
      const user=[
        'SUBJECT: '+(subject||'Not specified'),
        'GRADE: '+(level||'Not specified'),
        'QUESTION: '+question,
        'MAXIMUM MARKS: '+maximum,
        'TEACHER MARKING GUIDE: '+markingGuide,
        'PUPIL ANSWER: '+studentAnswer,
        'Return one JSON object now. Award marks for every guide point clearly expressed, including equivalent wording.'
      ].join('\n');
      // Pass structured chat messages to the pipeline. It applies the model's chat
      // template itself; manually templating to a string and tokenizing that string
      // again can add special tokens twice and confuse instruction-following.
      const messages=[{role:'system',content:system},{role:'user',content:user}];
      let output;
      try{output=await generator(messages,{max_new_tokens:180,do_sample:false,repetition_penalty:1.05,return_full_text:false});}
      catch(e){
        if(runtime&&runtime.device==='webgpu'&&/webgpu|ortrun/i.test(String(e&&e.message))){
          try{await generator.dispose?.();}catch(_){}
          generator=null;
          self.postMessage({type:'fallback',reason:'GPU marking failed on this device ('+String(e.message).slice(0,100)+').',size:WASM.approximateModelSize});return;
        }
        throw e;
      }
      const generated=Array.isArray(output)?output[0]?.generated_text:output?.generated_text;
      let raw='';
      if(typeof generated==='string')raw=generated;
      else if(Array.isArray(generated)){
        const assistant=[...generated].reverse().find(item=>item&&item.role==='assistant');
        raw=typeof assistant?.content==='string'?assistant.content:'';
      }else if(generated&&typeof generated==='object'){
        raw=typeof generated.content==='string'?generated.content:'';
      }else raw=String(generated??'');
      const checked=extractMarkingJSON(raw,maximum);
      if(!checked.valid){
        self.postMessage({type:'result',text:'MARKING FAILED — NO SCORE ACCEPTED\n'+checked.reason+'\n\nRaw model response:\n'+(raw||'[empty response]'),runtime,valid:false});return;
      }
      self.postMessage({type:'result',text:JSON.stringify(checked.result,null,2),runtime,valid:true});
    }
  }catch(error){
    loadPromise=null;
    if(error&&error.fallback){self.postMessage({type:'fallback',reason:error.message,size:WASM.approximateModelSize});return;}
    self.postMessage({type:'error',message:error&&error.message?error.message:String(error)});
  }
};
