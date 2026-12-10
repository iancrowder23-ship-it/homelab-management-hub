FROM python:3.12-slim
LABEL org.opencontainers.image.source="https://github.com/iancrowder23-ship-it/homelab-management-hub" \
      org.opencontainers.image.description="Homelab Hub API"

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY . .

# /secrets is the mount point of the generated-secrets volume; a fresh volume inherits
# this ownership, so the init service (same image) can write to it.
RUN useradd --system --uid 10001 hub \
    && mkdir /secrets && chown -R hub /app /secrets
USER hub

EXPOSE 8000

# Apply migrations, then serve. Only the web (nginx) container talks to us,
# so trusting forwarded headers from any peer on the compose network is fine.
CMD ["sh", "-c", "alembic upgrade head && exec uvicorn app.main:app --host 0.0.0.0 --port 8000 --proxy-headers --forwarded-allow-ips='*'"]
