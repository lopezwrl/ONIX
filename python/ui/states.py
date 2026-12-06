"""Visual states and color palette for the 3D fragmented particle orb."""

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
    rot_speed: float


STATE_VISUALS: dict[OrbState, StateVisual] = {
    OrbState.SLEEPING: StateVisual(
        label_pt="Dormindo",
        primary_rgb=(56, 189, 248),      # Azul claro suave
        secondary_rgb=(37, 99, 235),     # Azul profundo
        base_alpha=0.68,
        breath_speed=1.8,
        breath_depth=0.07,
        rot_speed=0.45,
    ),
    OrbState.LISTENING: StateVisual(
        label_pt="Ouvindo",
        primary_rgb=(34, 197, 94),       # Verde vivo
        secondary_rgb=(110, 231, 183),   # Menta brilhante
        base_alpha=0.95,
        breath_speed=2.6,
        breath_depth=0.08,
        rot_speed=0.95,
    ),
    OrbState.THINKING: StateVisual(
        label_pt="Pensando",
        primary_rgb=(168, 85, 247),      # Roxo
        secondary_rgb=(250, 204, 21),    # Amarelo
        base_alpha=0.95,
        breath_speed=3.8,
        breath_depth=0.10,
        rot_speed=1.85,
    ),
    OrbState.SPEAKING: StateVisual(
        label_pt="Falando",
        primary_rgb=(56, 189, 248),      # Ciano vibrante
        secondary_rgb=(165, 243, 252),   # Brilho claro
        base_alpha=0.98,
        breath_speed=3.0,
        breath_depth=0.08,
        rot_speed=1.25,
    ),
    OrbState.ERROR: StateVisual(
        label_pt="Erro",
        primary_rgb=(239, 68, 68),       # Vermelho
        secondary_rgb=(252, 165, 165),
        base_alpha=0.95,
        breath_speed=4.2,
        breath_depth=0.09,
        rot_speed=1.4,
    ),
    OrbState.OFFLINE: StateVisual(
        label_pt="Offline",
        primary_rgb=(156, 163, 175),     # Cinza
        secondary_rgb=(107, 114, 128),
        base_alpha=0.60,
        breath_speed=1.1,
        breath_depth=0.04,
        rot_speed=0.22,
    ),
}
