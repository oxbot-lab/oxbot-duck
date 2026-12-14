"""Register the seven Oxbot Duck expressive tasks under their training IDs."""

from dataclasses import replace

from mjlab.tasks.registry import register_mjlab_task
from mjlab_microduck.tasks import MicroduckOnPolicyRunner

from .config import make_expressive_env_cfg, make_expressive_rl_cfg

# Keep names compatible with existing checkpoints and training logs.
for task_id, motion, experiment, run in (
    ("Mjlab-Expressive-Excited-OxDuck", "Excited-R2", "oxduck_expressive_excited", "oxduck"),
    ("Mjlab-Expressive-Shy-OxDuck", "Shy-R2", "oxduck_expressive_shy", "oxduck"),
    ("Mjlab-Expressive-Giggle-OxDuck", "Giggle-R2", "oxduck_expressive_giggle", "oxduck"),
    ("Mjlab-Expressive-Sassy-OxDuck", "Sassy-R2", "oxduck_expressive_sassy", "oxduck"),
    ("Mjlab-Expressive-Proud-OxbotDuck", "ProudNeck12-R2", "oxbot_duck_expressive_proud", "oxbot_duck"),
    ("Mjlab-Expressive-Hmph-OxbotDuck", "Hmph-R2", "oxbot_duck_expressive_hmph", "oxbot_duck"),
    ("Mjlab-Expressive-Tremendous-70-OxbotDuck", "Tremendous-70", "oxbot_duck_expressive_tremendous70", "oxbot_duck"),
):
    register_mjlab_task(
        task_id=task_id,
        env_cfg=make_expressive_env_cfg(motion),
        play_env_cfg=make_expressive_env_cfg(motion, play=True),
        rl_cfg=replace(make_expressive_rl_cfg(motion), logger="tensorboard",
                       experiment_name=experiment, run_name=run, upload_model=False),
        runner_cls=MicroduckOnPolicyRunner,
    )
