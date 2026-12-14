"""Replay an Oxbot ONNX policy using the registered task's play environment on CPU."""

import argparse
from dataclasses import asdict
from pathlib import Path

import numpy as np
import onnxruntime as ort
import torch
from mjlab.envs import ManagerBasedRlEnv
from mjlab.rl import RslRlVecEnvWrapper
from mjlab.tasks.registry import list_tasks, load_env_cfg, load_rl_cfg, load_runner_cls
from mjlab_microduck.publish.manifest import ACTION_LEN, OBS_LEN


def load_policy(path: Path, task_id: str) -> ort.InferenceSession:
    session = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    exported_task = session.get_modelmeta().custom_metadata_map.get("task_id")
    if exported_task and exported_task != task_id:
        raise ValueError(f"Policy was exported for {exported_task}, requested {task_id}")
    for name, tensors, width in (
        ("input", session.get_inputs(), OBS_LEN),
        ("output", session.get_outputs(), ACTION_LEN),
    ):
        if len(tensors) != 1:
            raise ValueError(f"Expected one policy {name}, got {len(tensors)}")
        tensor = tensors[0]
        if tensor.type != "tensor(float)" or len(tensor.shape) != 2 or tensor.shape[1] != width:
            raise ValueError(f"Expected float32 [batch, {width}] {name}, got {tensor.type} {tensor.shape}")
        if isinstance(tensor.shape[0], int) and tensor.shape[0] != 1:
            raise ValueError(f"Expected {name} to accept a single robot, got {tensor.shape}")
    return session


def replay(task_id: str, path: Path, steps: int, checkpoint: Path | None) -> None:
    session = load_policy(path, task_id)
    input_name = session.get_inputs()[0].name
    cfg = load_env_cfg(task_id, play=True)
    cfg.scene.num_envs = 1
    agent = load_rl_cfg(task_id)
    sim = ManagerBasedRlEnv(cfg=cfg, device="cpu")
    try:
        env = RslRlVecEnvWrapper(sim, clip_actions=agent.clip_actions)
        reference = None
        if checkpoint is not None:
            runner = load_runner_cls(task_id)(env, asdict(agent), device="cpu")
            runner.load(str(checkpoint), map_location="cpu")
            reference = runner.get_inference_policy(device="cpu")
        obs = env.get_observations()
        max_error = 0.0
        with torch.inference_mode():
            for step in range(steps):
                actor = obs["actor"]
                if actor.shape != (1, OBS_LEN) or not torch.isfinite(actor).all():
                    raise ValueError(f"Step {step}: invalid {OBS_LEN}-value actor observation")
                action = session.run(None, {input_name: actor.numpy()})[0]
                if action.shape != (1, ACTION_LEN) or not np.isfinite(action).all():
                    raise ValueError(f"Step {step}: invalid {ACTION_LEN}-joint action")
                if reference is not None:
                    error = float(np.max(np.abs(action - reference(obs).numpy())))
                    if not np.isfinite(error) or error >= 1e-4:
                        raise ValueError(f"Step {step}: ONNX and checkpoint differ by {error:g}")
                    max_error = max(error, max_error)
                obs, _, _, _ = env.step(torch.from_numpy(action))
            if not torch.isfinite(obs["actor"]).all():
                raise ValueError(f"Non-finite observation after step {steps}")
        print(f"{task_id}: {steps} CPU steps, {OBS_LEN} observations -> {ACTION_LEN} actions")
        if reference is not None:
            print(f"Maximum absolute ONNX/checkpoint difference: {max_error:.3g}")
    finally:
        sim.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    tasks = [name for name in list_tasks() if "OxDuck" in name or "OxbotDuck" in name]
    parser.add_argument("task_id", choices=tasks)
    parser.add_argument("onnx", type=Path)
    parser.add_argument("--steps", type=int, default=100, help="Control steps to simulate")
    parser.add_argument("--checkpoint", type=Path, help="Compare ONNX actions to this PyTorch checkpoint")
    args = parser.parse_args()
    if args.steps < 1:
        parser.error("--steps must be positive")
    replay(args.task_id, args.onnx, args.steps, args.checkpoint)


if __name__ == "__main__":
    main()
