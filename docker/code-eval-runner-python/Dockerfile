FROM python:3.13-alpine

WORKDIR /runner
COPY runner.py /runner/runner.py

USER nobody
ENTRYPOINT ["python", "/runner/runner.py"]
