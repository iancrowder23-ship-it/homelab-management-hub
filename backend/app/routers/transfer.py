"""Import from Homepage, and export to Homepage's YAML format. See app/homepage.py."""

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from ..audit import audit
from ..db import get_db
from ..deps import require_role
from ..homepage import EXPORTS, HomepageError, apply_plan, build_plan
from ..models import User
from .services import _slugify

router = APIRouter(tags=["import-export"])

MAX_FILE = 1_000_000


class HomepageIn(BaseModel):
    services_yaml: str | None = Field(default=None, max_length=MAX_FILE)
    widgets_yaml: str | None = Field(default=None, max_length=MAX_FILE)
    bookmarks_yaml: str | None = Field(default=None, max_length=MAX_FILE)


def _plan(db: Session, body: HomepageIn):
    try:
        return build_plan(db, body.services_yaml, body.widgets_yaml, body.bookmarks_yaml)
    except HomepageError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc


@router.post("/import/homepage/preview")
def preview_homepage(body: HomepageIn, db: Session = Depends(get_db), _: User = Depends(require_role("editor"))):
    """What importing these files would create. Changes nothing."""
    return _plan(db, body).public()


@router.post("/import/homepage")
def import_homepage(body: HomepageIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    plan = _plan(db, body)
    created = apply_plan(db, plan, user.id, _slugify)
    audit(db, user, "import.homepage", None, detail=created, request=request)
    return {"created": created, **plan.public()}


class ExportIn(BaseModel):
    file: Literal["services", "widgets", "bookmarks"]


@router.post("/export/homepage")
def export_homepage(body: ExportIn, request: Request, db: Session = Depends(get_db), user: User = Depends(require_role("editor"))):
    """One Homepage-format YAML file, without secrets."""
    text = EXPORTS[body.file](db)
    audit(db, user, "export.homepage", f"{body.file}.yaml", request=request)
    return Response(text, media_type="application/yaml",
                    headers={"Content-Disposition": f'attachment; filename="{body.file}.yaml"'})
