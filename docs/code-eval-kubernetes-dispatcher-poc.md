# Kubernetes Code Eval Dispatcher POC

This branch explores a first-class Kubernetes dispatcher for self-hosted
Langfuse code evaluators.

Goals:

- keep evaluator source execution out of the Langfuse worker process
- avoid `insecure-local` outside development and tests
- support Python and TypeScript evaluators through isolated Kubernetes Jobs
- keep the implementation shaped for an upstream Langfuse contribution

The POC intentionally does not configure a remote fork or push target.
