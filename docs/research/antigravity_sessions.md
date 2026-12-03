# AntiGravity Session Storage Findings

> [!NOTE]
> Historical research note on early Antigravity desktop IDE storage (`~/.gemini/antigravity/conversations/*.pb`).
> Google's Antigravity CLI (`agy`, `~/.gemini/antigravity-cli`) **is now fully supported** in Yep Anywhere as the `agy` provider — see [`docs/project/antigravity.md`](../project/antigravity.md) for current architecture and protocol details.

## Overview
Investigation into discrepancies between YepAnywhere session visibility and AntiGravity storage.

## Findings

### 1. Storage Location
*   **YepAnywhere**: Scans `~/.gemini/tmp` (specifically project hash directories).
*   **AntiGravity**: Stores sessions in `~/.gemini/antigravity/conversations`.

### 2. File Format
*   **YepAnywhere**: Expects JSON files (`session-*.json`) with a specific schema.
*   **AntiGravity**: Uses Protocol Buffers (`*.pb`) with UUID filenames.

## Conclusion
YepAnywhere does not currently support AntiGravity sessions due to mismatches in both storage location and file format (JSON vs Protobuf).
