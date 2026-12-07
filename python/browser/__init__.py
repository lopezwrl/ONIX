"""Controlled web browser automation via Playwright."""

from python.browser.playwright_controller import (
    ALLOWED_URL_SCHEMES,
    EXTERNAL_WEB_END_TAG,
    EXTERNAL_WEB_START_TAG,
    SEARCH_ENGINES,
    BrowserResult,
    PlaywrightBrowserController,
    sanitize_web_text,
    validate_url,
)

__all__ = [
    "ALLOWED_URL_SCHEMES",
    "EXTERNAL_WEB_END_TAG",
    "EXTERNAL_WEB_START_TAG",
    "SEARCH_ENGINES",
    "BrowserResult",
    "PlaywrightBrowserController",
    "sanitize_web_text",
    "validate_url",
]
