# TeachMate AutoMark local model experiment

This is an isolated proof-of-concept. It does not replace or modify the live AutoMark workflow.

## Model under test

- Model: `onnx-community/Qwen2.5-0.5B-Instruct`
- Runtime: Transformers.js 4.3.2 + ONNX Runtime
- WebGPU path: `q4f16` (model file approximately 483 MB)
- WASM/CPU path: `q4` (model file approximately 786 MB)
- Model files are fetched from Hugging Face on demand, not committed to this Git repository.
- Transformers.js browser caching is enabled. Browser storage may still be cleared or evicted.

## Test page

Open `automark-model-lab.html` from the deployed TeachMate site. Tap **Download model and load locally**, wait for the model to finish loading, then run the sample marking test.

The page uses a dedicated Web Worker so model inference does not intentionally run on the page's main JavaScript thread. It does not call the AutoMark Render backend or save any scores to Firestore.

## Important limitations

- This is a model feasibility test, not a production marking engine.
- A 0.5B model may be too weak for nuanced marking, multi-step mathematics, diagrams, or complex explanations. Accuracy must be measured against teacher-marked scripts.
- CPU fallback requires a larger model file and may be slow or fail on devices with limited RAM.
- WebGPU availability does not guarantee that the device has enough memory or compatible drivers.
- Model-generated scores are untrusted suggestions. Teacher approval remains mandatory.
- The first model download needs internet. Subsequent use may work offline if all required model/runtime files remain in browser cache.
- Browser cache is not permanent storage; users need a way to re-download if files are evicted.

## Next stage

Compare model outputs against a small, anonymised teacher-marked test set. Only if quality and device performance are acceptable should this be connected to AutoMark's existing marking workflow. Handwriting recognition is a separate model and is not included in this first test.
