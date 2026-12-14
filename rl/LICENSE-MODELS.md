# 3D model licenses in Oxbot Duck RL

The printable Oxbot Duck structures and their Duck V1 simulation meshes (including the visual meshes and foot collision hulls) are licensed under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/legalcode). The upstream notice below describes files from the original Pollen Robotics distribution.

Duck V1 visual meshes derive from the printable Duck V1 airframe components (built upon Pollen Robotics’ open-source [Microduck](https://github.com/pollen-robotics/microduck)). Their geometry was simplified and transformed into link coordinates, and the two foot collision hulls were generated from the corresponding shoes and flexible TPU-85A soles.

The two leg cover meshes print_32.stl and print_33.stl use Oxbot Duck geometry rebuilt from a FEETECH left upper-leg reference by 机械行者Robo, with revised walls, holes and clearances. [Drawing credits and license](https://github.com/fanhao375/microduck-replica-cad/blob/1214bc668cc5bff4b33cd2b35729cfa6e3ee7583/README.md#声明与许可)

## Original Pollen Robotics distribution


Copyright Pollen Robotics

The 3D model files listed below are licensed under the
**Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International License
(CC BY-NC-SA 4.0)**.

- Summary: https://creativecommons.org/licenses/by-nc-sa/4.0/
- Full legal code: https://creativecommons.org/licenses/by-nc-sa/4.0/legalcode

## Files covered

- `src/mjlab_microduck/robot/microduck/assets/*.stl`
- `src/mjlab_microduck/robot/xl330_test_bench/assets/*.stl`

Everything else in this repository, including the MJCF robot descriptions (`.xml`),
the export configs (`config_mjcf_*.json`, `config.json`) and the Onshape part
metadata (`.part`), is licensed under the Apache License 2.0. See [LICENSE](LICENSE).

## Attribution

When you share these files or an adaptation of them (for example decimated or
converted meshes):

- credit **Pollen Robotics** and link to https://github.com/pollen-robotics/microduck_rl
- link to the CC BY-NC-SA 4.0 license
- say that you modified the files, if you did
- license your adaptation under CC BY-NC-SA 4.0

This is a summary only. The legal code linked above is what applies.
