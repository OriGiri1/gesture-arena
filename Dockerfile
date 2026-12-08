# One image: the built client plus the match server, which serves both the page and /ws.
#   docker build -t gesture-arena . && docker run -p 8000:8000 gesture-arena   ->  http://localhost:8000

FROM node:24-slim AS client
WORKDIR /app/client
COPY client/package.json client/package-lock.json ./
COPY client/scripts ./scripts
# postinstall copies the MediaPipe wasm and downloads the hand model into public/mediapipe
RUN npm ci
COPY client/ ./
COPY shared/ /app/shared/
RUN npm run build

FROM python:3.15-slim
WORKDIR /app/server
COPY server/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY shared/ /app/shared/
COPY server/*.py ./
COPY --from=client /app/client/dist /app/client/dist
RUN useradd --system app
USER app
ENV PORT=8000
EXPOSE 8000
HEALTHCHECK CMD python -c "import urllib.request,os; urllib.request.urlopen(f'http://127.0.0.1:{os.environ[\"PORT\"]}/health')"
CMD ["sh", "-c", "exec uvicorn main:app --host 0.0.0.0 --port ${PORT} --proxy-headers --forwarded-allow-ips='*'"]
