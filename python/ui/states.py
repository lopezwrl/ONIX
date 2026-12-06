"""Visual states and color palette for the floating orb."""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum


class OrbState(str, Enum):
    SLEEPING = "sleeping"
    LISTENING = "listening"
    THINKING = "thinking"
    SPEAKING = "speaking"
    ERROR = "error"
    OFFLINE = "offline"


@dataclass(frozen=True)
class StateVisual:
    label_pt: str
    primary_rgb: tuple[int, int, int]
    secondary_rgb: tuple[int, int, int]
    base_alpha: float
    breath_speed: float
    breath_depth: float


STATE_VISUALS: dict[OrbState, StateVisual] = {
    OrbState.SLEEPING: StateVisual(
        label_pt="Dormindo",
        primary_rgb=(59, 130, 246),      # Azul fraco
        secondary_rgb=(37, 99, 235),
        base_alpha=0.55,
        breath_speed=1.6,
        breath_depth=0.08,
    ),
    OrbState.LISTENING: StateVisual(
        label_pt="Ouvindo",
        primary_rgb=(34, 197, 94),       # Verde
        secondary_rgb=(74, 222, 128),
        base_alpha=0.90,
        breath_speed=2.4,
        breath_depth=0.06,
    ),
    OrbState.THINKING: StateVisual(
        label_pt="Pensando",
        primary_rgb=(168, 85, 247),      # Roxo
        secondary_rgb=(250, 204, 21),    # Amarelo
        base_alpha=0.92,
        breath_speed=3.8,
        breath_depth=0.10,
    ),
    OrbState.SPEAKING: StateVisual(
        label_pt="Falando",
        primary_rgb=(56, 189, 248),      # Azul claro vibrante
        secondary_rgb=(14, 165, 233),
        base_alpha=0.95,
        breath_speed=2.8,
        breath_depth=0.07,
    ),
    OrbState.ERROR: StateVisual(
        label_pt="Erro",
        primary_rgb=(239, 68, 68),       # Vermelho
        secondary_rgb=(248, 113, 113),
        base_alpha=0.95,
        breath_speed=4.2,
        breath_depth=0.09,
    ),
    OrbState.OFFLINE: StateVisual(
        label_pt="Offline",
        primary_rgb=(156, 163, 175),     # Cinza
        secondary_rgb=(107, 114, 128),
        base_alpha=0.65,
        breath_speed=1.2,
        breath_depth=0.05,
    ),
}
