"""Oxbot assets, registration and the interface shared with the board firmware."""
from pathlib import Path

import mujoco
import pytest

from mjlab.tasks.registry import list_tasks, load_env_cfg
from mjlab_microduck.robot.oxbot_constants import ACTUATOR_JSON


def test_oxbot_train_and_play_use_hd1910():
    tasks = [name for name in list_tasks() if name.endswith(("-OxDuck", "-OxbotDuck"))]
    assert len(tasks) == 14
    for name in tasks:
        for play in (False, True):
            cfg = load_env_cfg(name, play=play)
            robot = cfg.scene.entities["robot"]
            for actuator in robot.articulation.actuators:
                assert Path(actuator.json_path) == ACTUATOR_JSON
                assert actuator.per_joint_motors == ()
                assert actuator.kp_fw == 5
            assert cfg.sim.mujoco.timestep * cfg.decimation == pytest.approx(0.02)
            assert robot.spec_fn().compile().nu == 14
    upstream = load_env_cfg("Mjlab-Velocity-Flat-MicroDuck").scene.entities["robot"]
    assert upstream.articulation.actuators[0].json_path != str(ACTUATOR_JSON)


def test_v2_public_walk_stance():
    """Check both sole heights at the exported walking pose, in metres."""
    from mjlab_microduck.tasks import oxduck_walk_env_cfg as walk

    model_file = Path(walk.__file__).resolve().parents[1] / "robot/oxbot_v2/scene.xml"
    model = mujoco.MjModel.from_xml_path(str(model_file))
    data = mujoco.MjData(model)
    mujoco.mj_resetDataKeyframe(model, data, model.key("STAND").id)
    data.qpos[2] = walk.STAND_Z
    for side, sign in (("left", -1), ("right", 1)):
        for joint, angle in (("hip_pitch", walk.STAND_HIP), ("knee", walk.STAND_KNEE), ("ankle", -walk.STAND_ANKLE)):
            address = model.jnt_qposadr[model.joint(f"{side}_{joint}").id]
            data.qpos[address] = sign * angle
    mujoco.mj_forward(model, data)
    assert model.body_mass.sum() == pytest.approx(0.830, abs=0.001)
    visual_meshes = model.geom_dataid[(model.geom_group == 2) & (model.geom_dataid >= 0)]
    assert len(visual_meshes) == 39
    assert len(set(visual_meshes)) == 31
    for side in ("left", "right"):
        index = model.geom(f"{side}_foot_collision").id
        vertical = data.geom_xmat[index].reshape(3, 3)[2]
        mesh = model.geom_dataid[index]
        start = model.mesh_vertadr[mesh]
        vertices = model.mesh_vert[start:start + model.mesh_vertnum[mesh]]
        bottom = data.geom_xpos[index, 2] + (vertices @ vertical).min()
        assert bottom == pytest.approx(0.001, abs=0.00003)
