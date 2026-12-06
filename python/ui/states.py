"""Visual states and OrbNest-inspired dot/accent palette for the 3D particle orb."""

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
    dot_rgb: tuple[int, int, int]
    accent_rgb: tuple[int, int, int]
    base_alpha: float
    breath_speed: float
    breath_depth: float
    rot_speed: float


STATE_VISUALS: dict[OrbState, StateVisual] = {
    OrbState.SLEEPING: StateVisual(
        label_pt="Dormindo",
        dot_rgb=(244, 241, 234),      # #F4F1EA (OrbNest clean off-white)
        accent_rgb=(0, 212, 255),      # Ciano suave
        base_alpha=0.82,
        breath_speed=1.6,
        breath_depth=0.06,
        rot_speed=0.55,
    ),
    OrbState.LISTENING: StateVisual(
        label_pt="Ouvindo",
        dot_rgb=(236, 253, 245),
        accent_rgb=(0, 255, 163),      # Verde neon
        base_alpha=0.98,
        breath_speed=2.4,
        breath_depth=0.08,
        rot_speed=1.05,
    ),
    OrbState.THINKING: StateVisual(
        label_pt="Pensando",
        dot_rgb=(245, 243, 255),
        accent_rgb=(250, 204, 21),     # Amarelo/Roxo
        base_alpha=0.96,
        breath_speed=3.4,
        breath_depth=0.09,
        rot_speed=1.75,
    ),
    OrbState.SPEAKING: StateVisual(
        label_pt="Falando",
        dot_rgb=(244, 241, 234),
        accent_rgb=(0, 255, 203),      # #00FFCB (OrbNest signature accent)
        base_alpha=1.00,
        breath_speed=2.8,
        breath_depth=0.08,
        rot_speed=1.25,
    ),
    OrbState.ERROR: StateVisual(
        label_pt="Erro",
        dot_rgb=(254, 226, 226),
        accent_rgb=(239, 68, 68),      # Vermelho
        base_alpha=0.96,
        breath_speed=4.0,
        breath_depth=0.09,
        rot_speed=1.40,
    ),
    OrbState.OFFLINE: StateVisual(
        label_pt="Offline",
        dot_rgb=(180, 185, 194),
        accent_rgb=(107, 114, 128),    # Cinza
        base_alpha=0.58,
        breath_speed=1.0,
        breath_depth=0.04,
        rot_speed=0.25,
    ),
}
