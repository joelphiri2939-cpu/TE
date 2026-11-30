import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';

const MODEL_ID = 'onnx-community/Qwen2.5-0.5B-Instruct';
let generator = null;
let runtime = null;

env.allowRemoteModels = true;
env.allowLocalModels = false;
env.useBrowserCache = true;
env.useWasmCache = true;
env.cacheKey = 'teachmate-automark-qwen25-05b-v1';

self.onmessage = async (event) => {
  const message = event.data || {};
  try {
    if (message.type === 'load') {
      if (generator) {
        self.postMessage({ type: 'loaded', runtime });
        return;
      }

      const webgpuAvailable = typeof navigator !== 'undefined' && !!navigator.gpu;
      runtime = webgpuAvailable
        ? { device: 'webgpu', dtype: 'q4f16', approximateModelSize: '483 MB' }
        : { device: 'wasm', dtype: 'q4', approximateModelSize: '786 MB' };

      self.postMessage({
        type: 'status',
        message: `Preparing ${MODEL_ID} for ${runtime.device.toUpperCase()} (${runtime.approximateModelSize} model file, approximately).`
      });

      generator = await pipeline('text-generation', MODEL_ID, {
        device: runtime.device,
        dtype: runtime.dtype,
        progress_callback: (progress) => {
          const safe = {
            status: progress.status || '',
            name: progress.name || '',
            file: progress.file || '',
            progress: Number.isFinite(progress.progress) ? progress.progress : null,
            loaded: Number.isFinite(progress.loaded) ? progress.loaded : null,
            total: Number.isFinite(progress.total) ? progress.total : null
          };
          self.postMessage({ type: 'progress', progress: safe });
        }
      });

      self.postMessage({ type: 'loaded', runtime });
      return;
    }

    if (message.type === 'grade') {
      if (!generator) throw new Error('Load the model before running a marking test.');

      const { subject, level, question, maxMarks, markingGuide, studentAnswer } = message.payload || {};
      const system = [
        'You are an experimental assistant helping a teacher assess one student answer.',
        'Follow the teacher marking guide. Award partial credit only when supported by the answer.',
        'Do not reward an answer that is merely long. Do not penalise harmless wording differences when meaning is correct.',
        'Do not invent evidence. If handwriting transcription or the answer is unclear, flag it for teacher review.',
        'Never award more than the maximum marks. The teacher remains the final decision-maker.',
        'Return ONLY valid JSON with this exact structure:',
        '{"score":0,"max_score":0,"rationale":"...","evidence":"...","needs_teacher_review":true,"flags":[]}'
      ].join(' ');

      const user = [
        `Subject: ${subject || 'Not specified'}`,
        `Level: ${level || 'Not specified'}`,
        `Question: ${question || ''}`,
        `Maximum marks: ${Number(maxMarks) || 0}`,
        `Teacher marking guide: ${markingGuide || 'No guide supplied'}`,
        `Student answer: ${studentAnswer || '[Blank answer]'}`,
        'Assess only this answer. Keep the score between zero and the maximum. Explain which parts of the marking guide were met. If the evidence is insufficient, set needs_teacher_review to true.'
      ].join('\n');

      const prompt = generator.tokenizer.apply_chat_template(
        [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ],
        { tokenize: false, add_generation_prompt: true }
      );

      const output = await generator(prompt, {
        max_new_tokens: 300,
        do_sample: false,
        temperature: 0.1,
        return_full_text: false
      });

      const text = Array.isArray(output)
        ? String(output[0]?.generated_text ?? '')
        : String(output?.generated_text ?? output ?? '');

      self.postMessage({ type: 'result', text, runtime });
    }
  } catch (error) {
    self.postMessage({
      type: 'error',
      message: error && error.message ? error.message : String(error)
    });
  }
};
