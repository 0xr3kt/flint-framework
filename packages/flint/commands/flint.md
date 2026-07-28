---
description: Switch Flint runtime mode or style intensity
argument-hint: "[lite|ultra|style <level>]"
---

FLINT_RUNTIME_SWITCH $ARGUMENTS

Direct `ultra` and `lite` arguments are consumed by Flint's runtime hook. If this prompt reaches
the model for either direct mode, return only `FLINT_RUNTIME_HOOK_REQUIRED` and do not call tools.
For `style <level>`, change only communication intensity.
