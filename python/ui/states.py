"""Visual states and vivid color palette for the 3D fragmented particle orb."""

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
        dot_rgb=(96, 165, 250),       # Azul suave característico
        accent_rgb=(59, 130, 246),    # Azul médio
        base_alpha=0.58,
        breath_speed=1.6,
        breath_depth=0.06,
        rot_speed=0.55,
    ),
    OrbState.LISTENING: StateVisual(
        label_pt="Ouvindo",
        dot_rgb=(74, 222, 128),       # Verde claro vibrante
        accent_rgb=(0, 255, 136),     # Verde neon
        base_alpha=1.00,
        breath_speed=2.4,
        breath_depth=0.08,
        rot_speed=1.10,
    ),
    OrbState.THINKING: StateVisual(
        label_pt="Pensando",
        dot_rgb=(192, 132, 252),     # Roxo vivo
        accent_rgb=(250, 204, 21),    # Amarelo brilhante
        base_alpha=0.98,
        breath_speed=3.4,
        breath_depth=0.09,
        rot_speed=1.80,
    ),
    OrbState.SPEAKING: StateVisual(
        label_pt="Falando",
        dot_rgb=(56, 189, 248),      # Ciano vibrante
        accent_rgb=(0, 255, 203),     # Turquesa brilhante
        base_alpha=1.00,
        breath_speed=2.8,
        breath_depth=0.08,
        rot_speed=1.25,
    ),
    OrbState.ERROR: StateVisual(
        label_pt="Erro",
        dot_rgb=(248, 113, 113),     # Vermelho vivo
        accent_rgb=(239, 68, 68),     # Vermelho intenso
        base_alpha=1.00,
        breath_speed=4.0,
        breath_depth=0.09,
        rot_speed=1.40,
    ),
    OrbState.OFFLINE: StateVisual(
        label_pt="Offline",
        dot_rgb=(156, 163, 175),     # Cinza claro
        accent_rgb=(107, 114, 128),   # Cinza médio
        base_alpha=0.55,
        breath_speed=1.0,
        breath_depth=0.04,
        rot_speed=0.25,
    ),
}
