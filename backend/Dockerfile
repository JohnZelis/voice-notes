FROM python:3.12-slim

WORKDIR /app
COPY app.py /app/app.py

# The service is Python-stdlib only: no pip installs, nothing to patch.
ENV VN_HOST=0.0.0.0 \
    VN_PORT=8765 \
    VN_DATA_DIR=/data

VOLUME ["/data"]
EXPOSE 8765

# Required at deploy time: VN_TOKEN must be set or the server refuses to
# start (F-2). The token is generated on the host and typed into the PWA
# settings on the phone. Never bake a token into the image or commit one
# to the repo.

CMD ["python3", "app.py"]
