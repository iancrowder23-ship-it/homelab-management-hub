import asyncio
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from . import logos, notify
from . import recipes as recipe_engine
from .config import settings
from .keys import finish_pending_rotation
from .monitoring import MonitorRunner
from .routers import (
    assets,
    auth,
    automations,
    backgrounds,
    backup,
    bookmarks,
    cloudflare,
    discover,
    display,
    docs,
    grafana_proxy,
    hub_metrics,
    icons,
    incidents,
    integrations,
    monitors,
    network,
    notifications,
    passkeys,
    proxmox,
    recipes,
    services,
    sites,
    transfer,
    updates,
    users,
    vault,
    widgets,
)
from .routers import (
    settings as settings_router,
)

logging.basicConfig(level=settings.log_level.upper(), format="%(asctime)s %(levelname)s %(name)s: %(message)s")


@asynccontextmanager
async def lifespan(app: FastAPI):
    await asyncio.to_thread(finish_pending_rotation)
    await asyncio.to_thread(logos.fill_missing_on_start)
    await asyncio.to_thread(recipe_engine.recover_on_start)
    await asyncio.to_thread(notify.recover_on_start)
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
    # /api/hooks/ is authenticated by a token in the URL, never by the cookie.
    if (
        request.method in UNSAFE
        and request.url.path.startswith("/api/")
        and not request.url.path.startswith("/api/hooks/")
        and request.headers.get("x-requested-with") != "homelab-hub"
    ):
        return JSONResponse({"detail": "missing X-Requested-With header"}, status_code=403)
    return await call_next(request)


@app.get("/api/health")
def health():
    return {"ok": True}


for module in (auth, backup, users, services, sites, docs, vault, widgets, monitors, notifications, proxmox, settings_router,
               integrations, hub_metrics, bookmarks, icons, transfer, network, passkeys, automations, recipes, backgrounds, cloudflare,
               incidents, discover, assets, updates, display):
    app.include_router(module.router, prefix="/api")
# Grafana through the hub, at /grafana/ (not under /api).
app.include_router(grafana_proxy.router)
