# TeachMate AutoMark local model experiment

This is an isolated proof-of-concept. It does not replace or modify the live AutoMark workflow.

## Model under test
- Model: `onnx-community/Qwen2.5-0.5B-Instruct`
- Runtime: Transformers.js 4.3.2 + ONNX Runtime
- WebGPU path: `q4f16` (approx. 483 MB model file)
- WASM/CPU path: `q4` (approx. 786 MB model file)
- Model files are fetched from Hugging Face, not committed to this repository.

## Cache behaviour
- Transformers.js browser Cache API and WASM caching are enabled.
- The cache key is fixed as `teachmate-automark-qwen25-05b-v1`.
- The page requests persistent browser storage before model loading where supported.
- After the first successful download, subsequent loads in the same browser and same site origin should reuse cached files.
- Clearing browser/site data, using another browser, changing the site origin, or browser storage eviction can still remove the cache. Persistent storage permission reduces eviction risk but is not an absolute guarantee.
- The page now says "Load model from this device"; the worker checks the cache before fetching missing files.

## Marking response validation
The worker asks for a single JSON marking object and validates the score, maximum, and rationale. If the model produces unrelated text (for example, repeated subject names) or invalid JSON, the page reports a marking failure and does not accept a score. This prevents nonsense output from being mistaken for a mark; it does not guarantee that every valid model mark is academically correct.

## Test page
Open `automark-model-lab.html` from the deployed TeachMate site. Load the model, then run the sample marking test. The page uses a Web Worker and does not call the AutoMark Render backend or save scores to Firestore.

## Limitations
- This is an experimental model, not an approved marking engine.
- A 0.5B model may be weak on nuanced marking, multi-step mathematics, diagrams, and complex explanations. Measure against teacher-marked scripts.
- CPU fallback may be slow or fail on devices with limited RAM.
- WebGPU availability does not guarantee sufficient memory or compatible drivers.
- Model-generated scores are untrusted suggestions. Teacher approval remains mandatory.
- Handwriting recognition is a separate task and is not included.
