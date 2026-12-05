# API Verification Report: bing

- [x] char-limit-handling: rejected
- [ ] normal-translate: 
- [x] empty-input: SyntaxError: Unexpected end of JSON input
- [x] timeout-config: default 10s
- [x] retry-on-failure: node handles internally
- [x] error-classification: ok/error fields
- [x] adult-text: SyntaxError: Unexpected end of JSON input
- [x] batch-boundary: 5000 chars
- [x] rate-limit: node service enforces
- [x] availability: enabled

**Result: FAIL**
