# HydroSystem model graph core

Apache-2.0, see LICENSE. Snapshot of the local HydroSystem development tree (2026-12-13, base f374b6f + uncommitted model_graph work). Static conversion modules from hydrosystem/model_graph and GR4J / XAJ materials from examples/hydromodel/conversion-materials are kept together. No runtime import of the HydroSystem checkout.

DSH changes include a standalone step-based adapter derived from adapters/hydromodel/plugins/conversion.py, and a scoped adaptation of viewer_layers.js and viewer.html in client.js. Local changes add assignment normalization, causal convolution syntax, calendar bindings, and versioned equation digests. The DSH bridge owns snapshot resolution, approval, storage and display. The materials describe hydromodel 0.4.0 daily, single-basin physical parameters and the indicated variants only.
