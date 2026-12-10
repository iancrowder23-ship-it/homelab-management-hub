import asyncio
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from .config import settings
from .keys import finish_pending_rotation
from .monitoring import MonitorRunner
from .routers import (
    auth,
    backup,
    docs,
    monitors,
    notifications,
    proxmox,
    services,
    settings as settings_router,
    sites,
    users,
    vault,
    widgets,
)

logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(levelname)s %(name)s: %(message)s")


@asynccontextmanager
async def lifespan(app: FastAPI):
    await asyncio.to_thread(finish_pending_rotation)
    runner = MonitorRunner()
    runner.start()
    yield
    await runner.stop()


app = FastAPI(title="Homelab Hub", lifespan=lifespan, docs_url="/api/docs", openapi_url="/api/openapi.json", redoc_url=None)

UNSAFE = {"POST", "PUT", "PATCH", "DELETE"}


@app.middleware("http")
async def csrf_guard(request: Request, call_next):
    """Browsers cannot send custom headers cross-site without a CORS preflight (which we never
    approve), so requiring one on state-changing calls blocks CSRF on top of SameSite cookies."""
    if request.method in UNSAFE and request.url.path.startswith("/api/"):
        if request.headers.get("x-requested-with") != "homelab-hub":
            return JSONResponse({"detail": "missing X-Requested-With header"}, status_code=403)
    return await call_next(request)


@app.get("/api/health")
def health():
    return {"ok": True}


for module in (auth, backup, users, services, sites, docs, vault, widgets, monitors, notifications, proxmox, settings_router):
    app.include_router(module.router, prefix="/api")
