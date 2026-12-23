#!/usr/bin/env node
/**
 * v0.52.0-08 零件/组件适配器协议：自包含纯函数套件。
 *
 * 运行：node scripts/test-adapter-protocol.mjs
 * 约束：
 *   - 只依赖 node:* 内建与仓库 lib/**、parts/index.js；
 *   - 不启动 AutoCAD/worker、不联网、不读写 中间/ 夹具或任何临时文件；
 *   - 04 正例从 lib/drawing/contract/fixtures 只读加载；05 正例/GEN、两个 05 反例以
 *     数据副本内嵌在本文件（不读 中间/）；
 *   - 逐条打印 `ok - [组] 断言`，每组 `PASS  组名`；失败非零退出；
 *   - 尾行 `ADAPTER_PROTOCOL_TESTS groups=… passed=… failed=… assertions=… durationMs=…`
 *     与 `ADAPTER_PROTOCOL_SUMMARY {...}`。
 *
 * 覆盖：导出面/冻结/错误模型；注册表初态/隔离/只读；注册正反例（N-ADPT-03 四类 + 扩展）；
 * 能力推导/协商（14 词、全部视图/剖切/材料面、容错）；版本精确匹配；demo 参数合同/多错排序/
 * 校验器失败关闭；N-ADPT-02 路径与去重；贡献/invoke 非法形状与输入冻结；buildAdapterIR 与
 * projectToIR 规范字节对照（全部内建-only 04/05 正例）；demo 成功/失败/调用计数/确定性/规模；
 * 旧 11 型 buildPart 金样回归与 parts/index.js 加法导出。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import * as A from '../lib/adapters/index.js'
import * as DemoModule from '../lib/adapters/examples/demo-widget.js'
import * as LegacyLink from '../lib/adapters/legacy-link.js'
import {
  canonicalStringify,
  normalizeProject,
  projectHash,
  sortErrors,
  validateProject,
} from '../lib/drawing/index.js'
import { projectToIR } from '../lib/drawing/project/projection.js'
import { validateIR } from '../lib/drawing/ir/index.js'
import {
  COMPOSITION_CAPABILITY_TOKENS,
  ViewError,
  compositionCapabilitiesFor,
  validateViewCombinations,
} from '../lib/view/index.js'
import * as Parts from '../parts/index.js'

const { createDemoWidgetAdapter, DEMO_WIDGET_TYPE } = DemoModule

// =========================================================================== 内嵌 05 正例 / 05 反例（由生成器从只读夹具复制，套件运行时不读 中间/）
const GEN_POSITIVES = {
  "GEN-P01-1e-base.json": {
    "schema": "drawing-project/1",
    "specVersion": "1.0",
    "projectId": "gearbox-1e",
    "units": "mm",
    "sources": [
      {
        "id": "src:e1-course-calculation",
        "kind": "upstream-confirmed-structured",
        "confirmed": true,
        "reference": "《机械设计课程设计计算说明书》题号 1-E（带式输送机传动装置设计·三级传动），2026-11-30，表5-1、表5-2、表6-1、表8-1"
      },
      {
        "id": "src:e1-fixture-scaffold",
        "kind": "human-confirmed",
        "confirmed": true,
        "reference": "v0.52.0-05 验收夹具显式脚手架：图框、位姿、视图与标题栏均为夹具数据，不是 1-E 原始设计结论"
      }
    ],
    "sheet": {
      "paper": "A1",
      "orientation": "landscape",
      "scale": {
        "numerator": 1,
        "denominator": 2
      },
      "titleBlock": {
        "title": "1-E 齿轮传动底座夹具（非工作图）",
        "drawingNo": "V0520-05-E1-BASE",
        "designer": "fixture",
        "reviewer": "fixture",
        "date": "2026-12-21",
        "sheetCount": "1/1",
        "material": "见明细表"
      }
    },
    "partDefinitions": [
      {
        "id": "part:e1-hs-pinion",
        "name": "1-E 高速级小齿轮毛坯",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 2.5,
          "teeth": 24,
          "faceWidthMm": 65
        },
        "material": {
          "grade": "40Cr",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:e1-course-calculation",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "280HBS"
        }
      },
      {
        "id": "part:e1-hs-wheel",
        "name": "1-E 高速级大齿轮毛坯",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 2.5,
          "teeth": 67,
          "faceWidthMm": 60
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:e1-course-calculation",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "240HBS"
        }
      },
      {
        "id": "part:e1-ls-pinion",
        "name": "1-E 低速级小齿轮毛坯",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 3,
          "teeth": 28,
          "faceWidthMm": 89
        },
        "material": {
          "grade": "40Cr",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:e1-course-calculation",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "280HBS"
        }
      },
      {
        "id": "part:e1-ls-wheel",
        "name": "1-E 低速级大齿轮毛坯",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 3,
          "teeth": 58,
          "faceWidthMm": 84
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:e1-course-calculation",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "240HBS"
        }
      }
    ],
    "instances": [
      {
        "id": "inst:e1-hs-pinion-01",
        "partRef": "part:e1-hs-pinion",
        "position": [
          0,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:e1-hs-wheel-01",
        "partRef": "part:e1-hs-wheel",
        "position": [
          113.75,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:e1-ls-pinion-01",
        "partRef": "part:e1-ls-pinion",
        "position": [
          0,
          160
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:e1-ls-wheel-01",
        "partRef": "part:e1-ls-wheel",
        "position": [
          129,
          160
        ],
        "rotationDeg": 0,
        "quantity": 1
      }
    ],
    "mates": [
      {
        "id": "mate:e1-hs-mesh",
        "kind": "gearMesh",
        "fromInstanceRef": "inst:e1-hs-pinion-01",
        "toInstanceRef": "inst:e1-hs-wheel-01",
        "parameters": {
          "centerDistanceMm": 113.75
        }
      },
      {
        "id": "mate:e1-ls-mesh",
        "kind": "gearMesh",
        "fromInstanceRef": "inst:e1-ls-pinion-01",
        "toInstanceRef": "inst:e1-ls-wheel-01",
        "parameters": {
          "centerDistanceMm": 129
        }
      }
    ],
    "constraints": [
      {
        "id": "constraint:e1-hs-module",
        "kind": "parameterEquals",
        "target": {
          "partRef": "part:e1-hs-pinion",
          "parameter": "moduleMm"
        },
        "parameters": {
          "value": 2.5
        }
      },
      {
        "id": "constraint:e1-ls-teeth-range",
        "kind": "parameterRange",
        "target": {
          "partRef": "part:e1-ls-wheel",
          "parameter": "teeth"
        },
        "parameters": {
          "min": 50,
          "max": 60
        }
      }
    ],
    "views": [
      {
        "id": "view:e1-front",
        "kind": "front",
        "instanceRefs": [
          "inst:e1-hs-pinion-01",
          "inst:e1-hs-wheel-01",
          "inst:e1-ls-pinion-01",
          "inst:e1-ls-wheel-01"
        ],
        "origin": [
          160,
          190
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 2
        },
        "label": "主视图（夹具位姿）"
      },
      {
        "id": "view:e1-top",
        "kind": "top",
        "instanceRefs": [
          "inst:e1-hs-pinion-01",
          "inst:e1-hs-wheel-01",
          "inst:e1-ls-pinion-01",
          "inst:e1-ls-wheel-01"
        ],
        "origin": [
          160,
          80
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 2
        },
        "label": "俯视图（夹具位姿）",
        "alignment": {
          "viewRef": "view:e1-front",
          "mode": "sameX"
        }
      },
      {
        "id": "view:e1-section-full",
        "kind": "section",
        "instanceRefs": [
          "inst:e1-hs-pinion-01",
          "inst:e1-hs-wheel-01",
          "inst:e1-ls-pinion-01",
          "inst:e1-ls-wheel-01"
        ],
        "origin": [
          470,
          190
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 2
        },
        "label": "全剖（描述夹具）",
        "section": {
          "kind": "full",
          "cutLine": {
            "from": [
              0,
              0
            ],
            "to": [
              129,
              160
            ]
          },
          "viewDirection": [
            0,
            1
          ]
        }
      },
      {
        "id": "view:e1-detail",
        "kind": "detail",
        "instanceRefs": [
          "inst:e1-hs-pinion-01"
        ],
        "origin": [
          660,
          280
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 3,
          "denominator": 1
        },
        "label": "I",
        "detail": {
          "sourceViewRef": "view:e1-front",
          "center": [
            0,
            0
          ],
          "radiusMm": 30
        }
      }
    ],
    "annotations": [],
    "bom": {
      "rows": [
        {
          "itemNumber": 1,
          "instanceRef": "inst:e1-hs-pinion-01",
          "name": "高速级小齿轮毛坯",
          "quantity": 1,
          "material": "40Cr",
          "standard": "GB/T 3077-2015"
        },
        {
          "itemNumber": 2,
          "instanceRef": "inst:e1-hs-wheel-01",
          "name": "高速级大齿轮毛坯",
          "quantity": 1,
          "material": "45",
          "standard": "GB/T 699-2015"
        },
        {
          "itemNumber": 3,
          "instanceRef": "inst:e1-ls-pinion-01",
          "name": "低速级小齿轮毛坯",
          "quantity": 1,
          "material": "40Cr",
          "standard": "GB/T 3077-2015"
        },
        {
          "itemNumber": 4,
          "instanceRef": "inst:e1-ls-wheel-01",
          "name": "低速级大齿轮毛坯",
          "quantity": 1,
          "material": "45",
          "standard": "GB/T 699-2015"
        }
      ]
    },
    "technicalRequirements": []
  },
  "GEN-P02-gear-fine-pitch.json": {
    "schema": "drawing-project/1",
    "specVersion": "1.0",
    "projectId": "variant-gear-fine-pitch",
    "units": "mm",
    "sources": [
      {
        "id": "src:fixture-confirmed",
        "kind": "human-confirmed",
        "confirmed": true,
        "reference": "v0.52.0-05 验收夹具显式声明（仅夹具数据，不是产品默认或设计输出）"
      }
    ],
    "sheet": {
      "paper": "A4",
      "orientation": "landscape",
      "scale": {
        "numerator": 1,
        "denominator": 1
      },
      "titleBlock": {
        "title": "细模数多齿齿轮毛坯变体",
        "drawingNo": "V0520-05-GEN-P02"
      }
    },
    "partDefinitions": [
      {
        "id": "part:gear-fine-pitch",
        "name": "细模数多齿齿轮毛坯",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 1.25,
          "teeth": 96,
          "faceWidthMm": 16
        },
        "material": {
          "grade": "20CrMnTi",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "渗碳淬火+低温回火",
          "hardness": "58-62 HRC"
        }
      }
    ],
    "instances": [
      {
        "id": "inst:gear-fine-pitch-01",
        "partRef": "part:gear-fine-pitch",
        "position": [
          0,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      }
    ],
    "mates": [],
    "constraints": [],
    "views": [
      {
        "id": "view:e1-front",
        "kind": "front",
        "instanceRefs": [
          "inst:gear-fine-pitch-01"
        ],
        "origin": [
          60,
          90
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 1
        }
      }
    ],
    "annotations": [],
    "bom": {
      "rows": []
    },
    "technicalRequirements": []
  },
  "GEN-P03-gear-coarse-module.json": {
    "schema": "drawing-project/1",
    "specVersion": "1.0",
    "projectId": "variant-gear-coarse-module",
    "units": "mm",
    "sources": [
      {
        "id": "src:fixture-confirmed",
        "kind": "human-confirmed",
        "confirmed": true,
        "reference": "v0.52.0-05 验收夹具显式声明（仅夹具数据，不是产品默认或设计输出）"
      }
    ],
    "sheet": {
      "paper": "A3",
      "orientation": "landscape",
      "scale": {
        "numerator": 1,
        "denominator": 2
      },
      "titleBlock": {
        "title": "粗模数宽齿齿轮毛坯变体",
        "drawingNo": "V0520-05-GEN-P03"
      }
    },
    "partDefinitions": [
      {
        "id": "part:gear-coarse-module",
        "name": "粗模数宽齿齿轮毛坯",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 6,
          "teeth": 18,
          "faceWidthMm": 110
        },
        "material": {
          "grade": "42CrMo",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "285HBS"
        }
      }
    ],
    "instances": [
      {
        "id": "inst:gear-coarse-module-01",
        "partRef": "part:gear-coarse-module",
        "position": [
          0,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      }
    ],
    "mates": [],
    "constraints": [],
    "views": [
      {
        "id": "view:e1-front",
        "kind": "front",
        "instanceRefs": [
          "inst:gear-coarse-module-01"
        ],
        "origin": [
          100,
          130
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 2
        }
      }
    ],
    "annotations": [],
    "bom": {
      "rows": []
    },
    "technicalRequirements": []
  },
  "GEN-P04-shaft-single.json": {
    "schema": "drawing-project/1",
    "specVersion": "1.0",
    "projectId": "variant-shaft-single",
    "units": "mm",
    "sources": [
      {
        "id": "src:fixture-confirmed",
        "kind": "human-confirmed",
        "confirmed": true,
        "reference": "v0.52.0-05 验收夹具显式声明（仅夹具数据，不是产品默认或设计输出）"
      }
    ],
    "sheet": {
      "paper": "A4",
      "orientation": "landscape",
      "scale": {
        "numerator": 1,
        "denominator": 1
      },
      "titleBlock": {
        "title": "单段光轴变体",
        "drawingNo": "V0520-05-GEN-P04"
      }
    },
    "partDefinitions": [
      {
        "id": "part:shaft-single",
        "name": "单段光轴",
        "type": "shaft",
        "parameterVersion": "1.0",
        "parameters": {
          "segments": [
            {
              "diameterMm": 12,
              "lengthMm": 20
            }
          ]
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "220HBS"
        }
      }
    ],
    "instances": [
      {
        "id": "inst:shaft-single-01",
        "partRef": "part:shaft-single",
        "position": [
          0,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      }
    ],
    "mates": [],
    "constraints": [],
    "views": [
      {
        "id": "view:e1-front",
        "kind": "front",
        "instanceRefs": [
          "inst:shaft-single-01"
        ],
        "origin": [
          50,
          60
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 1
        }
      }
    ],
    "annotations": [],
    "bom": {
      "rows": []
    },
    "technicalRequirements": []
  },
  "GEN-P05-shaft-twelve-segments.json": {
    "schema": "drawing-project/1",
    "specVersion": "1.0",
    "projectId": "variant-shaft-twelve-segments",
    "units": "mm",
    "sources": [
      {
        "id": "src:fixture-confirmed",
        "kind": "human-confirmed",
        "confirmed": true,
        "reference": "v0.52.0-05 验收夹具显式声明（仅夹具数据，不是产品默认或设计输出）"
      }
    ],
    "sheet": {
      "paper": "A3",
      "orientation": "landscape",
      "scale": {
        "numerator": 2,
        "denominator": 3
      },
      "titleBlock": {
        "title": "十二段阶梯轴变体",
        "drawingNo": "V0520-05-GEN-P05"
      }
    },
    "partDefinitions": [
      {
        "id": "part:shaft-twelve-segments",
        "name": "十二段阶梯轴",
        "type": "shaft",
        "parameterVersion": "1.0",
        "parameters": {
          "segments": [
            {
              "diameterMm": 18,
              "lengthMm": 10
            },
            {
              "diameterMm": 22,
              "lengthMm": 14
            },
            {
              "diameterMm": 26,
              "lengthMm": 18
            },
            {
              "diameterMm": 30,
              "lengthMm": 22
            },
            {
              "diameterMm": 34,
              "lengthMm": 26
            },
            {
              "diameterMm": 38,
              "lengthMm": 30
            },
            {
              "diameterMm": 42,
              "lengthMm": 34
            },
            {
              "diameterMm": 36,
              "lengthMm": 28
            },
            {
              "diameterMm": 32,
              "lengthMm": 22
            },
            {
              "diameterMm": 28,
              "lengthMm": 18
            },
            {
              "diameterMm": 24,
              "lengthMm": 14
            },
            {
              "diameterMm": 20,
              "lengthMm": 12
            }
          ]
        },
        "material": {
          "grade": "40Cr",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "28-32 HRC"
        }
      }
    ],
    "instances": [
      {
        "id": "inst:shaft-twelve-segments-01",
        "partRef": "part:shaft-twelve-segments",
        "position": [
          0,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      }
    ],
    "mates": [],
    "constraints": [],
    "views": [
      {
        "id": "view:e1-front",
        "kind": "front",
        "instanceRefs": [
          "inst:shaft-twelve-segments-01"
        ],
        "origin": [
          80,
          120
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 2,
          "denominator": 3
        }
      }
    ],
    "annotations": [],
    "bom": {
      "rows": []
    },
    "technicalRequirements": []
  },
  "GEN-P06-single-stage-two-shaft.json": {
    "schema": "drawing-project/1",
    "specVersion": "1.0",
    "projectId": "topology-single-stage-two-shaft",
    "units": "mm",
    "sources": [
      {
        "id": "src:fixture-confirmed",
        "kind": "human-confirmed",
        "confirmed": true,
        "reference": "v0.52.0-05 验收夹具显式声明（仅夹具数据，不是产品默认或设计输出）"
      }
    ],
    "sheet": {
      "paper": "A3",
      "orientation": "landscape",
      "scale": {
        "numerator": 1,
        "denominator": 1
      },
      "titleBlock": {
        "title": "单级两轴拓扑",
        "drawingNo": "V0520-05-GEN-P06"
      }
    },
    "partDefinitions": [
      {
        "id": "part:single-stage-pinion",
        "name": "单级小齿轮",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 2,
          "teeth": 20,
          "faceWidthMm": 20
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "220HBS"
        }
      },
      {
        "id": "part:single-stage-wheel",
        "name": "单级大齿轮",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 2,
          "teeth": 40,
          "faceWidthMm": 20
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "220HBS"
        }
      },
      {
        "id": "part:single-stage-input-shaft",
        "name": "单级输入轴",
        "type": "shaft",
        "parameterVersion": "1.0",
        "parameters": {
          "segments": [
            {
              "diameterMm": 30,
              "lengthMm": 40
            }
          ]
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "220HBS"
        }
      },
      {
        "id": "part:single-stage-output-shaft",
        "name": "单级输出轴",
        "type": "shaft",
        "parameterVersion": "1.0",
        "parameters": {
          "segments": [
            {
              "diameterMm": 35,
              "lengthMm": 45
            }
          ]
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "220HBS"
        }
      }
    ],
    "instances": [
      {
        "id": "inst:single-stage-pinion-01",
        "partRef": "part:single-stage-pinion",
        "position": [
          0,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:single-stage-wheel-01",
        "partRef": "part:single-stage-wheel",
        "position": [
          60,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:single-stage-input-shaft-01",
        "partRef": "part:single-stage-input-shaft",
        "position": [
          0,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:single-stage-output-shaft-01",
        "partRef": "part:single-stage-output-shaft",
        "position": [
          60,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      }
    ],
    "mates": [
      {
        "id": "mate:single-stage-mesh",
        "kind": "gearMesh",
        "fromInstanceRef": "inst:single-stage-pinion-01",
        "toInstanceRef": "inst:single-stage-wheel-01",
        "parameters": {
          "centerDistanceMm": 60
        }
      },
      {
        "id": "mate:single-stage-pinion-shaft",
        "kind": "coaxial",
        "fromInstanceRef": "inst:single-stage-pinion-01",
        "toInstanceRef": "inst:single-stage-input-shaft-01",
        "parameters": {}
      },
      {
        "id": "mate:single-stage-wheel-shaft",
        "kind": "coaxial",
        "fromInstanceRef": "inst:single-stage-wheel-01",
        "toInstanceRef": "inst:single-stage-output-shaft-01",
        "parameters": {}
      }
    ],
    "constraints": [],
    "views": [
      {
        "id": "view:e1-front",
        "kind": "front",
        "instanceRefs": [
          "inst:single-stage-pinion-01",
          "inst:single-stage-wheel-01",
          "inst:single-stage-input-shaft-01",
          "inst:single-stage-output-shaft-01"
        ],
        "origin": [
          110,
          120
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 1
        }
      }
    ],
    "annotations": [],
    "bom": {
      "rows": []
    },
    "technicalRequirements": []
  },
  "GEN-P07-two-stage-three-shaft.json": {
    "schema": "drawing-project/1",
    "specVersion": "1.0",
    "projectId": "topology-two-stage-three-shaft",
    "units": "mm",
    "sources": [
      {
        "id": "src:fixture-confirmed",
        "kind": "human-confirmed",
        "confirmed": true,
        "reference": "v0.52.0-05 验收夹具显式声明（仅夹具数据，不是产品默认或设计输出）"
      }
    ],
    "sheet": {
      "paper": "A3",
      "orientation": "landscape",
      "scale": {
        "numerator": 1,
        "denominator": 1
      },
      "titleBlock": {
        "title": "两级三轴拓扑 A",
        "drawingNo": "V0520-05-topology-two-stage-three-shaft"
      }
    },
    "partDefinitions": [
      {
        "id": "part:two-stage-80-100-stage1-pinion",
        "name": "两级三轴拓扑 A·一级小齿轮",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 2,
          "teeth": 20,
          "faceWidthMm": 18
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "220HBS"
        }
      },
      {
        "id": "part:two-stage-80-100-stage1-wheel",
        "name": "两级三轴拓扑 A·一级大齿轮",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 2,
          "teeth": 60,
          "faceWidthMm": 18
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "220HBS"
        }
      },
      {
        "id": "part:two-stage-80-100-stage2-pinion",
        "name": "两级三轴拓扑 A·二级小齿轮",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 2.5,
          "teeth": 22,
          "faceWidthMm": 25
        },
        "material": {
          "grade": "40Cr",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "280HBS"
        }
      },
      {
        "id": "part:two-stage-80-100-stage2-wheel",
        "name": "两级三轴拓扑 A·二级大齿轮",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 2.5,
          "teeth": 58,
          "faceWidthMm": 25
        },
        "material": {
          "grade": "40Cr",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "280HBS"
        }
      },
      {
        "id": "part:two-stage-80-100-shaft-input",
        "name": "两级三轴拓扑 A·输入轴",
        "type": "shaft",
        "parameterVersion": "1.0",
        "parameters": {
          "segments": [
            {
              "diameterMm": 22,
              "lengthMm": 36
            }
          ]
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "220HBS"
        }
      },
      {
        "id": "part:two-stage-80-100-shaft-intermediate",
        "name": "两级三轴拓扑 A·中间轴",
        "type": "shaft",
        "parameterVersion": "1.0",
        "parameters": {
          "segments": [
            {
              "diameterMm": 26,
              "lengthMm": 42
            },
            {
              "diameterMm": 34,
              "lengthMm": 58
            }
          ]
        },
        "material": {
          "grade": "40Cr",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "280HBS"
        }
      },
      {
        "id": "part:two-stage-80-100-shaft-output",
        "name": "两级三轴拓扑 A·输出轴",
        "type": "shaft",
        "parameterVersion": "1.0",
        "parameters": {
          "segments": [
            {
              "diameterMm": 36,
              "lengthMm": 64
            },
            {
              "diameterMm": 42,
              "lengthMm": 48
            }
          ]
        },
        "material": {
          "grade": "40Cr",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "280HBS"
        }
      }
    ],
    "instances": [
      {
        "id": "inst:two-stage-80-100-stage1-pinion-01",
        "partRef": "part:two-stage-80-100-stage1-pinion",
        "position": [
          0,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:two-stage-80-100-stage1-wheel-01",
        "partRef": "part:two-stage-80-100-stage1-wheel",
        "position": [
          80,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:two-stage-80-100-stage2-pinion-01",
        "partRef": "part:two-stage-80-100-stage2-pinion",
        "position": [
          80,
          80
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:two-stage-80-100-stage2-wheel-01",
        "partRef": "part:two-stage-80-100-stage2-wheel",
        "position": [
          180,
          80
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:two-stage-80-100-shaft-input-01",
        "partRef": "part:two-stage-80-100-shaft-input",
        "position": [
          0,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:two-stage-80-100-shaft-intermediate-01",
        "partRef": "part:two-stage-80-100-shaft-intermediate",
        "position": [
          80,
          80
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:two-stage-80-100-shaft-output-01",
        "partRef": "part:two-stage-80-100-shaft-output",
        "position": [
          180,
          80
        ],
        "rotationDeg": 0,
        "quantity": 1
      }
    ],
    "mates": [
      {
        "id": "mate:two-stage-80-100-stage1-mesh",
        "kind": "gearMesh",
        "fromInstanceRef": "inst:two-stage-80-100-stage1-pinion-01",
        "toInstanceRef": "inst:two-stage-80-100-stage1-wheel-01",
        "parameters": {
          "centerDistanceMm": 80
        }
      },
      {
        "id": "mate:two-stage-80-100-stage2-mesh",
        "kind": "gearMesh",
        "fromInstanceRef": "inst:two-stage-80-100-stage2-pinion-01",
        "toInstanceRef": "inst:two-stage-80-100-stage2-wheel-01",
        "parameters": {
          "centerDistanceMm": 100
        }
      },
      {
        "id": "mate:two-stage-80-100-input-coaxial",
        "kind": "coaxial",
        "fromInstanceRef": "inst:two-stage-80-100-stage1-pinion-01",
        "toInstanceRef": "inst:two-stage-80-100-shaft-input-01",
        "parameters": {}
      },
      {
        "id": "mate:two-stage-80-100-stage1-wheel-coaxial",
        "kind": "coaxial",
        "fromInstanceRef": "inst:two-stage-80-100-stage1-wheel-01",
        "toInstanceRef": "inst:two-stage-80-100-shaft-intermediate-01",
        "parameters": {}
      },
      {
        "id": "mate:two-stage-80-100-stage2-pinion-coaxial",
        "kind": "coaxial",
        "fromInstanceRef": "inst:two-stage-80-100-stage2-pinion-01",
        "toInstanceRef": "inst:two-stage-80-100-shaft-intermediate-01",
        "parameters": {}
      },
      {
        "id": "mate:two-stage-80-100-output-coaxial",
        "kind": "coaxial",
        "fromInstanceRef": "inst:two-stage-80-100-stage2-wheel-01",
        "toInstanceRef": "inst:two-stage-80-100-shaft-output-01",
        "parameters": {}
      }
    ],
    "constraints": [],
    "views": [
      {
        "id": "view:e1-front",
        "kind": "front",
        "instanceRefs": [
          "inst:two-stage-80-100-stage1-pinion-01",
          "inst:two-stage-80-100-stage1-wheel-01",
          "inst:two-stage-80-100-stage2-pinion-01",
          "inst:two-stage-80-100-stage2-wheel-01",
          "inst:two-stage-80-100-shaft-input-01",
          "inst:two-stage-80-100-shaft-intermediate-01",
          "inst:two-stage-80-100-shaft-output-01"
        ],
        "origin": [
          180,
          190
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 1
        },
        "label": "主视图"
      },
      {
        "id": "view:e1-top",
        "kind": "top",
        "instanceRefs": [
          "inst:two-stage-80-100-stage1-pinion-01",
          "inst:two-stage-80-100-stage1-wheel-01",
          "inst:two-stage-80-100-stage2-pinion-01",
          "inst:two-stage-80-100-stage2-wheel-01"
        ],
        "origin": [
          180,
          70
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 1
        },
        "label": "俯视图",
        "alignment": {
          "viewRef": "view:e1-front",
          "mode": "sameX"
        }
      }
    ],
    "annotations": [],
    "bom": {
      "rows": []
    },
    "technicalRequirements": []
  },
  "GEN-P08-three-stage-four-shaft.json": {
    "schema": "drawing-project/1",
    "specVersion": "1.0",
    "projectId": "topology-three-stage-four-shaft",
    "units": "mm",
    "sources": [
      {
        "id": "src:fixture-confirmed",
        "kind": "human-confirmed",
        "confirmed": true,
        "reference": "v0.52.0-05 验收夹具显式声明（仅夹具数据，不是产品默认或设计输出）"
      }
    ],
    "sheet": {
      "paper": "A2",
      "orientation": "landscape",
      "scale": {
        "numerator": 1,
        "denominator": 2
      },
      "titleBlock": {
        "title": "三级四轴拓扑",
        "drawingNo": "V0520-05-GEN-P08"
      }
    },
    "partDefinitions": [
      {
        "id": "part:three-stage-s1-pinion",
        "name": "三级四轴·一级小齿轮",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 1.5,
          "teeth": 20,
          "faceWidthMm": 12
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "220HBS"
        }
      },
      {
        "id": "part:three-stage-s1-wheel",
        "name": "三级四轴·一级大齿轮",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 1.5,
          "teeth": 40,
          "faceWidthMm": 12
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "220HBS"
        }
      },
      {
        "id": "part:three-stage-s2-pinion",
        "name": "三级四轴·二级小齿轮",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 2,
          "teeth": 24,
          "faceWidthMm": 20
        },
        "material": {
          "grade": "40Cr",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "280HBS"
        }
      },
      {
        "id": "part:three-stage-s2-wheel",
        "name": "三级四轴·二级大齿轮",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 2,
          "teeth": 48,
          "faceWidthMm": 20
        },
        "material": {
          "grade": "40Cr",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "280HBS"
        }
      },
      {
        "id": "part:three-stage-s3-pinion",
        "name": "三级四轴·三级小齿轮",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 2.5,
          "teeth": 22,
          "faceWidthMm": 28
        },
        "material": {
          "grade": "42CrMo",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "280HBS"
        }
      },
      {
        "id": "part:three-stage-s3-wheel",
        "name": "三级四轴·三级大齿轮",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 2.5,
          "teeth": 55,
          "faceWidthMm": 28
        },
        "material": {
          "grade": "42CrMo",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "280HBS"
        }
      },
      {
        "id": "part:three-stage-shaft-1",
        "name": "三级四轴·轴 1",
        "type": "shaft",
        "parameterVersion": "1.0",
        "parameters": {
          "segments": [
            {
              "diameterMm": 16,
              "lengthMm": 36
            }
          ]
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "220HBS"
        }
      },
      {
        "id": "part:three-stage-shaft-2",
        "name": "三级四轴·轴 2",
        "type": "shaft",
        "parameterVersion": "1.0",
        "parameters": {
          "segments": [
            {
              "diameterMm": 18,
              "lengthMm": 30
            },
            {
              "diameterMm": 24,
              "lengthMm": 44
            }
          ]
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "220HBS"
        }
      },
      {
        "id": "part:three-stage-shaft-3",
        "name": "三级四轴·轴 3",
        "type": "shaft",
        "parameterVersion": "1.0",
        "parameters": {
          "segments": [
            {
              "diameterMm": 30,
              "lengthMm": 56
            },
            {
              "diameterMm": 36,
              "lengthMm": 46
            }
          ]
        },
        "material": {
          "grade": "40Cr",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "280HBS"
        }
      },
      {
        "id": "part:three-stage-shaft-4",
        "name": "三级四轴·轴 4",
        "type": "shaft",
        "parameterVersion": "1.0",
        "parameters": {
          "segments": [
            {
              "diameterMm": 40,
              "lengthMm": 70
            },
            {
              "diameterMm": 46,
              "lengthMm": 36
            }
          ]
        },
        "material": {
          "grade": "40Cr",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "280HBS"
        }
      }
    ],
    "instances": [
      {
        "id": "inst:three-stage-s1-pinion-01",
        "partRef": "part:three-stage-s1-pinion",
        "position": [
          0,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:three-stage-s1-wheel-01",
        "partRef": "part:three-stage-s1-wheel",
        "position": [
          45,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:three-stage-s2-pinion-01",
        "partRef": "part:three-stage-s2-pinion",
        "position": [
          45,
          80
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:three-stage-s2-wheel-01",
        "partRef": "part:three-stage-s2-wheel",
        "position": [
          117,
          80
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:three-stage-s3-pinion-01",
        "partRef": "part:three-stage-s3-pinion",
        "position": [
          117,
          180
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:three-stage-s3-wheel-01",
        "partRef": "part:three-stage-s3-wheel",
        "position": [
          213.25,
          180
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:three-stage-shaft-1-01",
        "partRef": "part:three-stage-shaft-1",
        "position": [
          0,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:three-stage-shaft-2-01",
        "partRef": "part:three-stage-shaft-2",
        "position": [
          45,
          80
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:three-stage-shaft-3-01",
        "partRef": "part:three-stage-shaft-3",
        "position": [
          117,
          80
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:three-stage-shaft-4-01",
        "partRef": "part:three-stage-shaft-4",
        "position": [
          213.25,
          180
        ],
        "rotationDeg": 0,
        "quantity": 1
      }
    ],
    "mates": [
      {
        "id": "mate:three-stage-s1-mesh",
        "kind": "gearMesh",
        "fromInstanceRef": "inst:three-stage-s1-pinion-01",
        "toInstanceRef": "inst:three-stage-s1-wheel-01",
        "parameters": {
          "centerDistanceMm": 45
        }
      },
      {
        "id": "mate:three-stage-s2-mesh",
        "kind": "gearMesh",
        "fromInstanceRef": "inst:three-stage-s2-pinion-01",
        "toInstanceRef": "inst:three-stage-s2-wheel-01",
        "parameters": {
          "centerDistanceMm": 72
        }
      },
      {
        "id": "mate:three-stage-s3-mesh",
        "kind": "gearMesh",
        "fromInstanceRef": "inst:three-stage-s3-pinion-01",
        "toInstanceRef": "inst:three-stage-s3-wheel-01",
        "parameters": {
          "centerDistanceMm": 96.25
        }
      },
      {
        "id": "mate:three-stage-shaft-1-coaxial",
        "kind": "coaxial",
        "fromInstanceRef": "inst:three-stage-s1-pinion-01",
        "toInstanceRef": "inst:three-stage-shaft-1-01",
        "parameters": {}
      },
      {
        "id": "mate:three-stage-shaft-2-gear-a",
        "kind": "coaxial",
        "fromInstanceRef": "inst:three-stage-s1-wheel-01",
        "toInstanceRef": "inst:three-stage-shaft-2-01",
        "parameters": {}
      },
      {
        "id": "mate:three-stage-shaft-2-gear-b",
        "kind": "coaxial",
        "fromInstanceRef": "inst:three-stage-s2-pinion-01",
        "toInstanceRef": "inst:three-stage-shaft-2-01",
        "parameters": {}
      },
      {
        "id": "mate:three-stage-shaft-3-gear-a",
        "kind": "coaxial",
        "fromInstanceRef": "inst:three-stage-s2-wheel-01",
        "toInstanceRef": "inst:three-stage-shaft-3-01",
        "parameters": {}
      },
      {
        "id": "mate:three-stage-shaft-3-gear-b",
        "kind": "coaxial",
        "fromInstanceRef": "inst:three-stage-s3-pinion-01",
        "toInstanceRef": "inst:three-stage-shaft-3-01",
        "parameters": {}
      },
      {
        "id": "mate:three-stage-shaft-4-coaxial",
        "kind": "coaxial",
        "fromInstanceRef": "inst:three-stage-s3-wheel-01",
        "toInstanceRef": "inst:three-stage-shaft-4-01",
        "parameters": {}
      }
    ],
    "constraints": [],
    "views": [
      {
        "id": "view:e1-front",
        "kind": "front",
        "instanceRefs": [
          "inst:three-stage-s1-pinion-01",
          "inst:three-stage-s1-wheel-01",
          "inst:three-stage-s2-pinion-01",
          "inst:three-stage-s2-wheel-01",
          "inst:three-stage-s3-pinion-01",
          "inst:three-stage-s3-wheel-01",
          "inst:three-stage-shaft-1-01",
          "inst:three-stage-shaft-2-01",
          "inst:three-stage-shaft-3-01",
          "inst:three-stage-shaft-4-01"
        ],
        "origin": [
          240,
          220
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 2
        },
        "label": "主视图"
      },
      {
        "id": "view:e1-section",
        "kind": "section",
        "instanceRefs": [
          "inst:three-stage-s1-pinion-01",
          "inst:three-stage-s1-wheel-01",
          "inst:three-stage-s2-pinion-01",
          "inst:three-stage-s2-wheel-01",
          "inst:three-stage-s3-pinion-01",
          "inst:three-stage-s3-wheel-01",
          "inst:three-stage-shaft-1-01",
          "inst:three-stage-shaft-2-01",
          "inst:three-stage-shaft-3-01",
          "inst:three-stage-shaft-4-01"
        ],
        "origin": [
          480,
          220
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 2
        },
        "label": "全剖（描述）",
        "section": {
          "kind": "full",
          "cutLine": {
            "from": [
              0,
              0
            ],
            "to": [
              213.25,
              180
            ]
          },
          "viewDirection": [
            0,
            1
          ]
        }
      }
    ],
    "annotations": [],
    "bom": {
      "rows": []
    },
    "technicalRequirements": []
  },
  "GEN-P09-two-stage-shifted-center.json": {
    "schema": "drawing-project/1",
    "specVersion": "1.0",
    "projectId": "variant-two-stage-center-shift",
    "units": "mm",
    "sources": [
      {
        "id": "src:fixture-confirmed",
        "kind": "human-confirmed",
        "confirmed": true,
        "reference": "v0.52.0-05 验收夹具显式声明（仅夹具数据，不是产品默认或设计输出）"
      }
    ],
    "sheet": {
      "paper": "A3",
      "orientation": "landscape",
      "scale": {
        "numerator": 1,
        "denominator": 1
      },
      "titleBlock": {
        "title": "两级三轴拓扑 B（中心距变更）",
        "drawingNo": "V0520-05-variant-two-stage-center-shift"
      }
    },
    "partDefinitions": [
      {
        "id": "part:two-stage-83-105-stage1-pinion",
        "name": "两级三轴拓扑 B（中心距变更）·一级小齿轮",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 2,
          "teeth": 21,
          "faceWidthMm": 19
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "220HBS"
        }
      },
      {
        "id": "part:two-stage-83-105-stage1-wheel",
        "name": "两级三轴拓扑 B（中心距变更）·一级大齿轮",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 2,
          "teeth": 62,
          "faceWidthMm": 19
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "220HBS"
        }
      },
      {
        "id": "part:two-stage-83-105-stage2-pinion",
        "name": "两级三轴拓扑 B（中心距变更）·二级小齿轮",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 2.5,
          "teeth": 24,
          "faceWidthMm": 26
        },
        "material": {
          "grade": "40Cr",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "280HBS"
        }
      },
      {
        "id": "part:two-stage-83-105-stage2-wheel",
        "name": "两级三轴拓扑 B（中心距变更）·二级大齿轮",
        "type": "gearBlank",
        "parameterVersion": "1.0",
        "parameters": {
          "moduleMm": 2.5,
          "teeth": 60,
          "faceWidthMm": 26
        },
        "material": {
          "grade": "40Cr",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "280HBS"
        }
      },
      {
        "id": "part:two-stage-83-105-shaft-input",
        "name": "两级三轴拓扑 B（中心距变更）·输入轴",
        "type": "shaft",
        "parameterVersion": "1.0",
        "parameters": {
          "segments": [
            {
              "diameterMm": 24,
              "lengthMm": 38
            }
          ]
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "220HBS"
        }
      },
      {
        "id": "part:two-stage-83-105-shaft-intermediate",
        "name": "两级三轴拓扑 B（中心距变更）·中间轴",
        "type": "shaft",
        "parameterVersion": "1.0",
        "parameters": {
          "segments": [
            {
              "diameterMm": 28,
              "lengthMm": 44
            },
            {
              "diameterMm": 36,
              "lengthMm": 60
            }
          ]
        },
        "material": {
          "grade": "40Cr",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "280HBS"
        }
      },
      {
        "id": "part:two-stage-83-105-shaft-output",
        "name": "两级三轴拓扑 B（中心距变更）·输出轴",
        "type": "shaft",
        "parameterVersion": "1.0",
        "parameters": {
          "segments": [
            {
              "diameterMm": 38,
              "lengthMm": 66
            },
            {
              "diameterMm": 44,
              "lengthMm": 50
            }
          ]
        },
        "material": {
          "grade": "40Cr",
          "standard": "GB/T 3077-2015"
        },
        "sourceRef": "src:fixture-confirmed",
        "heatTreatment": {
          "requirement": "调质",
          "hardness": "280HBS"
        }
      }
    ],
    "instances": [
      {
        "id": "inst:two-stage-83-105-stage1-pinion-01",
        "partRef": "part:two-stage-83-105-stage1-pinion",
        "position": [
          0,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:two-stage-83-105-stage1-wheel-01",
        "partRef": "part:two-stage-83-105-stage1-wheel",
        "position": [
          83,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:two-stage-83-105-stage2-pinion-01",
        "partRef": "part:two-stage-83-105-stage2-pinion",
        "position": [
          83,
          80
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:two-stage-83-105-stage2-wheel-01",
        "partRef": "part:two-stage-83-105-stage2-wheel",
        "position": [
          188,
          80
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:two-stage-83-105-shaft-input-01",
        "partRef": "part:two-stage-83-105-shaft-input",
        "position": [
          0,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:two-stage-83-105-shaft-intermediate-01",
        "partRef": "part:two-stage-83-105-shaft-intermediate",
        "position": [
          83,
          80
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:two-stage-83-105-shaft-output-01",
        "partRef": "part:two-stage-83-105-shaft-output",
        "position": [
          188,
          80
        ],
        "rotationDeg": 0,
        "quantity": 1
      }
    ],
    "mates": [
      {
        "id": "mate:two-stage-83-105-stage1-mesh",
        "kind": "gearMesh",
        "fromInstanceRef": "inst:two-stage-83-105-stage1-pinion-01",
        "toInstanceRef": "inst:two-stage-83-105-stage1-wheel-01",
        "parameters": {
          "centerDistanceMm": 83
        }
      },
      {
        "id": "mate:two-stage-83-105-stage2-mesh",
        "kind": "gearMesh",
        "fromInstanceRef": "inst:two-stage-83-105-stage2-pinion-01",
        "toInstanceRef": "inst:two-stage-83-105-stage2-wheel-01",
        "parameters": {
          "centerDistanceMm": 105
        }
      },
      {
        "id": "mate:two-stage-83-105-input-coaxial",
        "kind": "coaxial",
        "fromInstanceRef": "inst:two-stage-83-105-stage1-pinion-01",
        "toInstanceRef": "inst:two-stage-83-105-shaft-input-01",
        "parameters": {}
      },
      {
        "id": "mate:two-stage-83-105-stage1-wheel-coaxial",
        "kind": "coaxial",
        "fromInstanceRef": "inst:two-stage-83-105-stage1-wheel-01",
        "toInstanceRef": "inst:two-stage-83-105-shaft-intermediate-01",
        "parameters": {}
      },
      {
        "id": "mate:two-stage-83-105-stage2-pinion-coaxial",
        "kind": "coaxial",
        "fromInstanceRef": "inst:two-stage-83-105-stage2-pinion-01",
        "toInstanceRef": "inst:two-stage-83-105-shaft-intermediate-01",
        "parameters": {}
      },
      {
        "id": "mate:two-stage-83-105-output-coaxial",
        "kind": "coaxial",
        "fromInstanceRef": "inst:two-stage-83-105-stage2-wheel-01",
        "toInstanceRef": "inst:two-stage-83-105-shaft-output-01",
        "parameters": {}
      }
    ],
    "constraints": [],
    "views": [
      {
        "id": "view:e1-front",
        "kind": "front",
        "instanceRefs": [
          "inst:two-stage-83-105-stage1-pinion-01",
          "inst:two-stage-83-105-stage1-wheel-01",
          "inst:two-stage-83-105-stage2-pinion-01",
          "inst:two-stage-83-105-stage2-wheel-01",
          "inst:two-stage-83-105-shaft-input-01",
          "inst:two-stage-83-105-shaft-intermediate-01",
          "inst:two-stage-83-105-shaft-output-01"
        ],
        "origin": [
          180,
          190
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 1
        },
        "label": "主视图"
      },
      {
        "id": "view:e1-top",
        "kind": "top",
        "instanceRefs": [
          "inst:two-stage-83-105-stage1-pinion-01",
          "inst:two-stage-83-105-stage1-wheel-01",
          "inst:two-stage-83-105-stage2-pinion-01",
          "inst:two-stage-83-105-stage2-wheel-01"
        ],
        "origin": [
          180,
          70
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 1
        },
        "label": "俯视图",
        "alignment": {
          "viewRef": "view:e1-front",
          "mode": "sameX"
        }
      }
    ],
    "annotations": [],
    "bom": {
      "rows": []
    },
    "technicalRequirements": []
  },
  "GEN-P10-external-adapter.json": {
    "schema": "drawing-project/1",
    "specVersion": "1.0",
    "projectId": "variant-external-widget",
    "units": "mm",
    "sources": [
      {
        "id": "src:fixture-confirmed",
        "kind": "human-confirmed",
        "confirmed": true,
        "reference": "v0.52.0-05 验收夹具显式声明（仅夹具数据，不是产品默认或设计输出）"
      }
    ],
    "sheet": {
      "paper": "A4",
      "orientation": "landscape",
      "scale": {
        "numerator": 1,
        "denominator": 1
      },
      "titleBlock": {
        "title": "外部适配器接入夹具",
        "drawingNo": "V0520-05-GEN-P10"
      }
    },
    "partDefinitions": [
      {
        "id": "part:demo-widget",
        "name": "测试适配器零件",
        "type": "x-demo.widget",
        "parameterVersion": "1.0",
        "parameters": {
          "outer": [
            [
              0,
              0
            ],
            [
              60,
              0
            ],
            [
              60,
              25
            ],
            [
              0,
              25
            ]
          ],
          "mountingHoles": [
            [
              8,
              8
            ],
            [
              52,
              8
            ]
          ],
          "finish": "anodized"
        },
        "material": {
          "grade": "6061-T6",
          "standard": "GB/T 3190-2020"
        },
        "sourceRef": "src:fixture-confirmed"
      }
    ],
    "instances": [
      {
        "id": "inst:demo-widget-01",
        "partRef": "part:demo-widget",
        "position": [
          0,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      }
    ],
    "mates": [],
    "constraints": [],
    "views": [
      {
        "id": "view:e1-front",
        "kind": "front",
        "instanceRefs": [
          "inst:demo-widget-01"
        ],
        "origin": [
          80,
          80
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 1
        }
      }
    ],
    "annotations": [
      {
        "id": "ann:demo-widget-install-note",
        "kind": "note",
        "payload": {
          "text": "夹具：外部适配器挂载测试，不代表内置零件库承诺。"
        }
      }
    ],
    "bom": {
      "rows": []
    },
    "technicalRequirements": []
  },
  "GEN-P11-custom-profile-flange.json": {
    "schema": "drawing-project/1",
    "specVersion": "1.0",
    "projectId": "variant-custom-profile-flange",
    "units": "mm",
    "sources": [
      {
        "id": "src:fixture-confirmed",
        "kind": "human-confirmed",
        "confirmed": true,
        "reference": "v0.52.0-05 验收夹具显式声明（仅夹具数据，不是产品默认或设计输出）"
      }
    ],
    "sheet": {
      "paper": "A3",
      "orientation": "landscape",
      "scale": {
        "numerator": 1,
        "denominator": 1
      },
      "titleBlock": {
        "title": "带孔通用轮廓法兰板",
        "drawingNo": "V0520-05-GEN-P11"
      }
    },
    "partDefinitions": [
      {
        "id": "part:flange-plate",
        "name": "四孔安装法兰板",
        "type": "customProfile",
        "parameterVersion": "1.0",
        "parameters": {
          "outer": [
            [
              0,
              0
            ],
            [
              120,
              0
            ],
            [
              120,
              80
            ],
            [
              0,
              80
            ]
          ],
          "holes": [
            [
              [
                20,
                20
              ],
              [
                32,
                20
              ],
              [
                32,
                32
              ],
              [
                20,
                32
              ]
            ],
            [
              [
                88,
                20
              ],
              [
                100,
                20
              ],
              [
                100,
                32
              ],
              [
                88,
                32
              ]
            ],
            [
              [
                20,
                48
              ],
              [
                32,
                48
              ],
              [
                32,
                60
              ],
              [
                20,
                60
              ]
            ],
            [
              [
                88,
                48
              ],
              [
                100,
                48
              ],
              [
                100,
                60
              ],
              [
                88,
                60
              ]
            ]
          ]
        },
        "material": {
          "grade": "Q235A",
          "standard": "GB/T 700-2006"
        },
        "sourceRef": "src:fixture-confirmed"
      }
    ],
    "instances": [
      {
        "id": "inst:flange-01",
        "partRef": "part:flange-plate",
        "position": [
          0,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      },
      {
        "id": "inst:flange-02",
        "partRef": "part:flange-plate",
        "position": [
          160,
          0
        ],
        "rotationDeg": 15,
        "quantity": 1
      }
    ],
    "mates": [],
    "constraints": [],
    "views": [
      {
        "id": "view:e1-front",
        "kind": "front",
        "instanceRefs": [
          "inst:flange-01",
          "inst:flange-02"
        ],
        "origin": [
          90,
          100
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 1
        }
      }
    ],
    "annotations": [],
    "bom": {
      "rows": [
        {
          "itemNumber": 1,
          "instanceRef": "inst:flange-01",
          "name": "四孔安装法兰板",
          "quantity": 1,
          "material": "Q235A"
        }
      ]
    },
    "technicalRequirements": []
  },
}
const NEG05_FIXTURES = {
  "adapter-capability-unsupported.json": {
    "schema": "drawing-project/1",
    "specVersion": "1.0",
    "projectId": "negative-adapter-capability",
    "units": "mm",
    "sources": [
      {
        "id": "src:fixture-confirmed",
        "kind": "human-confirmed",
        "confirmed": true,
        "reference": "v0.52.0-05 验收夹具显式声明（仅夹具数据，不是产品默认或设计输出）"
      }
    ],
    "sheet": {
      "paper": "A3",
      "orientation": "landscape",
      "scale": {
        "numerator": 1,
        "denominator": 1
      },
      "titleBlock": {
        "title": "适配器能力不足反例",
        "drawingNo": "V0520-05-NEG-ADAPTER-CAP"
      }
    },
    "partDefinitions": [
      {
        "id": "part:demo-widget",
        "name": "测试适配器零件",
        "type": "x-demo.widget",
        "parameterVersion": "1.0",
        "parameters": {
          "outer": [
            [
              0,
              0
            ],
            [
              60,
              0
            ],
            [
              60,
              25
            ],
            [
              0,
              25
            ]
          ],
          "mountingHoles": [
            [
              8,
              8
            ],
            [
              52,
              8
            ]
          ],
          "finish": "anodized"
        },
        "material": {
          "grade": "6061-T6",
          "standard": "GB/T 3190-2020"
        },
        "sourceRef": "src:fixture-confirmed"
      }
    ],
    "instances": [
      {
        "id": "inst:demo-widget-01",
        "partRef": "part:demo-widget",
        "position": [
          0,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      }
    ],
    "mates": [],
    "constraints": [],
    "views": [
      {
        "id": "view:e1-front",
        "kind": "front",
        "instanceRefs": [
          "inst:demo-widget-01"
        ],
        "origin": [
          80,
          80
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 1
        }
      },
      {
        "id": "view:e1-section-test",
        "kind": "section",
        "instanceRefs": [
          "inst:demo-widget-01"
        ],
        "origin": [
          200,
          100
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 1
        },
        "section": {
          "kind": "full",
          "cutLine": {
            "from": [
              0,
              0
            ],
            "to": [
              60,
              25
            ]
          },
          "viewDirection": [
            0,
            1
          ]
        }
      }
    ],
    "annotations": [],
    "bom": {
      "rows": []
    },
    "technicalRequirements": []
  },
  "adapter-version-incompatible.json": {
    "schema": "drawing-project/1",
    "specVersion": "1.0",
    "projectId": "negative-adapter-version",
    "units": "mm",
    "sources": [
      {
        "id": "src:fixture-confirmed",
        "kind": "human-confirmed",
        "confirmed": true,
        "reference": "v0.52.0-05 验收夹具显式声明（仅夹具数据，不是产品默认或设计输出）"
      }
    ],
    "sheet": {
      "paper": "A3",
      "orientation": "landscape",
      "scale": {
        "numerator": 1,
        "denominator": 1
      },
      "titleBlock": {
        "title": "反例夹具",
        "drawingNo": "V0520-05-NEG"
      }
    },
    "partDefinitions": [
      {
        "id": "part:e1-shaft-version",
        "name": "版本不兼容轴",
        "type": "shaft",
        "parameterVersion": "1.1",
        "parameters": {
          "segments": [
            {
              "diameterMm": 20,
              "lengthMm": 30
            }
          ]
        },
        "material": {
          "grade": "45",
          "standard": "GB/T 699-2015"
        },
        "sourceRef": "src:fixture-confirmed"
      }
    ],
    "instances": [
      {
        "id": "inst:e1-shaft-version-01",
        "partRef": "part:e1-shaft-version",
        "position": [
          0,
          0
        ],
        "rotationDeg": 0,
        "quantity": 1
      }
    ],
    "mates": [],
    "constraints": [],
    "views": [
      {
        "id": "view:e1-front",
        "kind": "front",
        "instanceRefs": [
          "inst:e1-shaft-version-01"
        ],
        "origin": [
          80,
          80
        ],
        "rotationDeg": 0,
        "scale": {
          "numerator": 1,
          "denominator": 1
        }
      }
    ],
    "annotations": [],
    "bom": {
      "rows": []
    },
    "technicalRequirements": []
  },
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const FIXTURE_DIR_04 = path.join(ROOT, 'lib', 'drawing', 'contract', 'fixtures')

function load04(name) {
  return JSON.parse(readFileSync(path.join(FIXTURE_DIR_04, name), 'utf8'))
}

// =========================================================================== mini harness
let assertionCount = 0
let groupCount = 0
let failedGroupCount = 0
let currentGroup = 'init'
const failures = []
const timings = []
const startedAt = performance.now()

function passed(text) {
  console.log(`ok - [${currentGroup}] ${text}`)
}
function ok(cond, msg) {
  assertionCount += 1
  if (!cond) throw new Error(`断言失败：${msg}`)
  passed(msg)
}
function eq(actual, expected, msg) {
  assertionCount += 1
  if (!Object.is(actual, expected)) {
    throw new Error(`断言失败：${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
  }
  passed(msg)
}
function deepEq(actual, expected, msg) {
  assertionCount += 1
  try {
    assert.deepStrictEqual(actual, expected)
  } catch (error) {
    throw new Error(`断言失败：${msg}：${String(error.message).split('\n').slice(0, 10).join(' | ')}`)
  }
  passed(msg)
}
function throwsSync(fn, check, msg) {
  assertionCount += 1
  let caught
  let threw = false
  try {
    fn()
  } catch (error) {
    threw = true
    caught = error
  }
  if (!threw) throw new Error(`断言失败：${msg}（未抛出）`)
  let good = true
  if (check instanceof RegExp) good = check.test(String(caught && caught.message))
  else if (typeof check === 'function') good = check(caught) === true
  if (!good) throw new Error(`断言失败：${msg}（异常不符合预期：${caught && caught.message}）`)
  passed(msg)
  return caught
}
async function rejectsAsync(fn, check, msg) {
  assertionCount += 1
  let caught
  let threw = false
  try {
    await fn()
  } catch (error) {
    threw = true
    caught = error
  }
  if (!threw) throw new Error(`断言失败：${msg}（未拒绝）`)
  let good = true
  if (check instanceof RegExp) good = check.test(String(caught && caught.message))
  else if (typeof check === 'function') good = check(caught) === true
  if (!good) throw new Error(`断言失败：${msg}（拒绝原因不符合预期：${caught && caught.message}）`)
  passed(msg)
  return caught
}
async function group(name, fn) {
  groupCount += 1
  currentGroup = name
  const t0 = performance.now()
  try {
    await fn()
    timings.push({ name, ms: Number((performance.now() - t0).toFixed(2)) })
    console.log(`PASS  ${name}`)
  } catch (error) {
    failedGroupCount += 1
    const ms = Number((performance.now() - t0).toFixed(2))
    timings.push({ name, ms, failed: true })
    failures.push({ name, message: error && error.message ? error.message : String(error), stack: error && error.stack ? error.stack : '' })
    console.log(`FAIL  ${name} :: ${error && error.message ? error.message : String(error)}`)
  }
}

// =========================================================================== 通用纯函数辅助
/** 深克隆普通 JSON 形值（保留 NaN/-0 与自有 __proto__ 数据键；不用 JSON 序列化以免丢 NaN）。 */
function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value)) {
      Object.defineProperty(out, key, {
        value: cloneValue(value[key]), enumerable: true, writable: true, configurable: true,
      })
    }
    return out
  }
  return value
}
function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}
function sameCanonical(a, b) {
  return canonicalStringify(a) === canonicalStringify(b)
}
function hasExactKeys(object, keys) {
  return JSON.stringify(Object.keys(object).sort()) === JSON.stringify([...keys].sort())
}

// =========================================================================== 错误形状断言
/**
 * 精确断言五字段错误：code/path/objectId（省略或精确值）/message 前缀/hint 非空/键集合。
 * expected.objectId 缺省表示必须没有 objectId 自有属性。
 */
function checkError(error, expected, label) {
  ok(error !== null && typeof error === 'object' && !Array.isArray(error), `${label}: 错误是普通对象`)
  eq(error.code, expected.code, `${label}: code=${expected.code}`)
  eq(error.path, expected.path, `${label}: path=${expected.path}`)
  if (Object.hasOwn(expected, 'objectId')) {
    eq(error.objectId, expected.objectId, `${label}: objectId=${expected.objectId}`)
    deepEq(Object.keys(error).sort(), ['code', 'hint', 'message', 'objectId', 'path'], `${label}: 含 objectId 的五字段`)
  } else {
    ok(!Object.hasOwn(error, 'objectId'), `${label}: 无 objectId 自有属性`)
    deepEq(Object.keys(error).sort(), ['code', 'hint', 'message', 'path'], `${label}: 无 objectId 的四字段`)
  }
  ok(typeof error.message === 'string' && error.message.startsWith(`[${expected.code}] `), `${label}: message 以 [${expected.code}] 开头`)
  ok(typeof error.hint === 'string' && error.hint.trim().length > 0, `${label}: hint 非空字符串`)
}

/** 成功/失败结果键集合的辅助。 */
function checkHasNoIrOrCounts(result, label) {
  ok(!Object.hasOwn(result, 'ir'), `${label}: 失败结果无 ir`)
  ok(!Object.hasOwn(result, 'counts'), `${label}: 失败结果无 counts`)
}

// =========================================================================== 注册表断言辅助
function registrySnapshot(registry) {
  const types = A.listAdapters(registry)
  return { types, defs: types.map((type) => A.getAdapter(registry, type)) }
}
function expectRegistrationFailure(registry, definition, label) {
  const before = registrySnapshot(registry)
  let result
  let threw = false
  try {
    result = A.registerAdapter(registry, definition)
  } catch (error) {
    threw = true
  }
  ok(!threw, `${label}: registerAdapter 不抛普通异常`)
  ok(result !== null && typeof result === 'object' && result.ok === false, `${label}: 返回 ok:false`)
  eq(result.errorCount, 1, `${label}: errorCount=1`)
  ok(Array.isArray(result.errors) && result.errors.length === 1, `${label}: errors 恰 1 条`)
  checkError(result.errors[0], { code: 'INVALID_ADAPTER_REGISTRATION', path: '' }, label)
  deepEq(Object.keys(result).sort(), ['errorCount', 'errors', 'ok'], `${label}: 注册失败信封恰 {ok,errorCount,errors}`)
  const after = registrySnapshot(registry)
  deepEq(after.types, before.types, `${label}: 失败后 listAdapters 不变`)
  ok(after.defs.every((definitionNow, index) => definitionNow === before.defs[index]), `${label}: 失败后 getAdapter 定义引用逐项不变`)
  return result
}
function expectRegistrationOk(registry, definition, label, expectedType) {
  const result = A.registerAdapter(registry, definition)
  ok(result !== null && typeof result === 'object' && result.ok === true, `${label}: 注册成功`)
  eq(result.type, expectedType, `${label}: 返回 type=${expectedType}`)
  deepEq(Object.keys(result).sort(), ['ok', 'type'], `${label}: 注册成功信封恰 {ok,type}`)
  return result
}

// =========================================================================== 描述符 / 工程样例工厂
function newRegistryWith(definitions = []) {
  const registry = A.createAdapterRegistry()
  for (const definition of definitions) {
    const result = A.registerAdapter(registry, definition)
    if (!result || result.ok !== true) {
      throw new Error(`测试前置失败：无法注册 ${definition && definition.type}：${JSON.stringify(result && result.errors)}`)
    }
  }
  return registry
}
function demoDescriptor(overrides = {}) {
  return { ...createDemoWidgetAdapter(), ...overrides }
}
function demoRegistry(overrides = {}) {
  return newRegistryWith([demoDescriptor(overrides)])
}
function validDemoParams() {
  return cloneValue(GEN_POSITIVES['GEN-P10-external-adapter.json'].partDefinitions[0].parameters)
}
function demoPart(id = 'part:demo-widget', parameters = validDemoParams()) {
  return {
    id,
    type: 'x-demo.widget',
    parameterVersion: '1.0',
    parameters,
    material: { grade: '6061-T6', standard: 'GB/T 3190-2020' },
    sourceRef: 'src:test-confirmed',
  }
}
function basePart(id, type, parameters, extra = {}) {
  return {
    id,
    type,
    parameterVersion: '1.0',
    parameters,
    material: { grade: '6061-T6', standard: 'GB/T 3190-2020' },
    sourceRef: 'src:test-confirmed',
    ...extra,
  }
}
function shaftPart(id = 'part:shaft', segments = [{ diameterMm: 20, lengthMm: 30 }, { diameterMm: 15, lengthMm: 25 }]) {
  return basePart(id, 'shaft', { segments })
}
function gearBlankPart(id = 'part:gear-blank') {
  return basePart(id, 'gearBlank', { moduleMm: 2.5, teeth: 31, faceWidthMm: 12 })
}
function standardPart(id = 'part:standard') {
  return basePart(id, 'standardPart', {}, {
    standard: { standardId: 'GB/T 5782', version: '2016', specKey: 'M10x30' },
  })
}
function customProfilePart(id = 'part:plate', parameters = { outer: [[0, 0], [40, 0], [40, 20], [0, 20]], holes: [] }) {
  return basePart(id, 'customProfile', parameters)
}
function makeInstance(id, partRef, position = [0, 0], rotationDeg = 0) {
  return { id, partRef, position: [...position], rotationDeg, quantity: 1 }
}
function makeView(id, kind, instanceRefs, extra = {}) {
  return {
    id,
    kind,
    instanceRefs: [...instanceRefs],
    origin: [0, 0],
    rotationDeg: 0,
    scale: { numerator: 1, denominator: 1 },
    ...extra,
  }
}
function makeSectionView(id, instanceRefs, sectionKind = 'full', extra = {}) {
  const section = { kind: sectionKind, cutLine: { from: [0, 0], to: [60, 25] }, viewDirection: [0, 1] }
  if (sectionKind === 'half') section.halfSide = 'left'
  if (sectionKind === 'local') section.localBoundary = { points: [[0, 0], [20, 0], [20, 20], [0, 20]] }
  const { section: sectionPatch, ...rest } = extra
  if (sectionPatch !== undefined) Object.assign(section, sectionPatch)
  return makeView(id, 'section', instanceRefs, { origin: [200, 100], section, ...rest })
}
function makeDetailView(id, instanceRefs, sourceViewRef, extra = {}) {
  return makeView(id, 'detail', instanceRefs, {
    origin: [100, 50],
    scale: { numerator: 2, denominator: 1 },
    detail: { sourceViewRef, center: [20, 10], radiusMm: 10 },
    ...extra,
  })
}
function projectShell({ projectId = 'adapter-suite-project', parts, instances, views, annotations = [] }) {
  return {
    schema: 'drawing-project/1',
    specVersion: '1.0',
    projectId,
    units: 'mm',
    sources: [{
      id: 'src:test-confirmed',
      kind: 'human-confirmed',
      confirmed: true,
      reference: '适配器协议套件内自建的显式测试输入（不是产品默认或设计输出）',
    }],
    sheet: {
      paper: 'A3',
      orientation: 'landscape',
      scale: { numerator: 1, denominator: 1 },
      titleBlock: { title: '适配器协议套件样例', drawingNo: 'ADAPTER-SUITE-001' },
    },
    partDefinitions: parts,
    instances,
    mates: [],
    constraints: [],
    views,
    annotations,
    bom: { rows: [] },
    technicalRequirements: [],
  }
}
function gen10() {
  return cloneValue(GEN_POSITIVES['GEN-P10-external-adapter.json'])
}
function builtinRegistry() {
  return A.createAdapterRegistry()
}


// =========================================================================== 01 导出面 / 常量 / 错误模型
await group('01 导出面与冻结常量', () => {
  const expectedExports = [
    'ADAPTER_DEFINITION_FIELDS', 'ADAPTER_ERROR_CODES', 'ADAPTER_MATERIAL_SURFACES',
    'ADAPTER_PROTOCOL_SCHEMA', 'ADAPTER_PROTOCOL_VERSION', 'ADAPTER_SECTION_KINDS',
    'ADAPTER_VIEW_KINDS', 'BUILTIN_ADAPTER_TYPES', 'buildAdapterIR', 'checkAdapterCapabilities',
    'createAdapterRegistry', 'declaredCapabilitiesOf', 'getAdapter', 'hasAdapter', 'invokeAdapter',
    'isAdapterRegistry', 'listAdapters', 'registerAdapter', 'requiredAdapterCapabilities',
    'validateProjectAdapters',
  ].sort()
  deepEq(Object.keys(A).sort(), expectedExports, 'index.js 公开导出恰为冻结的 20 个名字')
  ok(!Object.hasOwn(A, 'DEMO_WIDGET_TYPE') && !Object.hasOwn(A, 'createDemoWidgetAdapter'), 'demo 适配器不从 index.js 重导出')
  deepEq(Object.keys(DemoModule).sort(), ['DEMO_WIDGET_TYPE', 'createDemoWidgetAdapter'], 'demo 模块只导出 DEMO_WIDGET_TYPE/createDemoWidgetAdapter')
  eq(DemoModule.DEMO_WIDGET_TYPE, 'x-demo.widget', 'DEMO_WIDGET_TYPE = x-demo.widget')

  eq(A.ADAPTER_PROTOCOL_SCHEMA, 'part-adapter-protocol/1', 'ADAPTER_PROTOCOL_SCHEMA')
  eq(A.ADAPTER_PROTOCOL_VERSION, '1.0', 'ADAPTER_PROTOCOL_VERSION')
  deepEq(A.BUILTIN_ADAPTER_TYPES, ['shaft', 'gearBlank', 'standardPart', 'customProfile'], 'BUILTIN_ADAPTER_TYPES 值/顺序')
  deepEq(A.ADAPTER_VIEW_KINDS, ['front', 'top', 'end', 'section', 'detail'], 'ADAPTER_VIEW_KINDS 值/顺序')
  deepEq(A.ADAPTER_SECTION_KINDS, ['full', 'half', 'local', 'oblique', 'removed'], 'ADAPTER_SECTION_KINDS 值/顺序')
  deepEq(A.ADAPTER_MATERIAL_SURFACES, ['outer', 'materialFaces', 'hidden'], 'ADAPTER_MATERIAL_SURFACES 值/顺序')
  deepEq(A.ADAPTER_DEFINITION_FIELDS, [
    'type', 'compatibleVersions', 'supportsViews', 'supportsSections', 'materialSurfaces',
    'validateParameters', 'buildContribution',
  ], 'ADAPTER_DEFINITION_FIELDS 值/顺序')
  deepEq(A.ADAPTER_ERROR_CODES, [
    'UNKNOWN_PART_TYPE', 'ADAPTER_VERSION_INCOMPATIBLE', 'PART_CAPABILITY_UNSUPPORTED',
    'INVALID_ADAPTER_REGISTRATION', 'DRAWING_DATA_INCOMPLETE', 'INVALID_FIELD_TYPE',
    'INVALID_FIELD_VALUE', 'UNKNOWN_FIELD',
  ], 'ADAPTER_ERROR_CODES 值/顺序（8 码）')
  ok(Object.isFrozen(COMPOSITION_CAPABILITY_TOKENS) && COMPOSITION_CAPABILITY_TOKENS.length === 14, 'COMPOSITION_CAPABILITY_TOKENS 为 14 词冻结数组')
  eq(COMPOSITION_CAPABILITY_TOKENS[10], 'detail:enlarge', '能力词第 10 位为 detail:enlarge')
  eq(COMPOSITION_CAPABILITY_TOKENS[13], 'visible:hidden', '能力词第 13 位为 visible:hidden')

  const frozenArrays = [
    ['BUILTIN_ADAPTER_TYPES', A.BUILTIN_ADAPTER_TYPES], ['ADAPTER_VIEW_KINDS', A.ADAPTER_VIEW_KINDS],
    ['ADAPTER_SECTION_KINDS', A.ADAPTER_SECTION_KINDS], ['ADAPTER_MATERIAL_SURFACES', A.ADAPTER_MATERIAL_SURFACES],
    ['ADAPTER_DEFINITION_FIELDS', A.ADAPTER_DEFINITION_FIELDS], ['ADAPTER_ERROR_CODES', A.ADAPTER_ERROR_CODES],
  ]
  for (const [name, array] of frozenArrays) {
    ok(Object.isFrozen(array), `${name} 被冻结`)
    const before = JSON.stringify(array)
    let threw = false
    try { array.push('__mutated__') } catch { threw = true }
    ok(threw && JSON.stringify(array) === before, `${name} 不可被调用方改写`)
  }

  const d1 = createDemoWidgetAdapter()
  const d2 = createDemoWidgetAdapter()
  ok(d1 !== d2, 'createDemoWidgetAdapter 每次返回新对象')
  ok(d1.supportsViews !== d2.supportsViews && d1.validateParameters !== d2.validateParameters, 'demo 描述符的数组/函数每次全新')
  eq(d1.type, 'x-demo.widget', 'demo type')
  deepEq(d1.compatibleVersions, ['1.0'], 'demo compatibleVersions')
  deepEq(d1.supportsViews, ['front'], 'demo 只声明 front')
  deepEq(d1.supportsSections, [], 'demo supportsSections 显式空')
  deepEq(d1.materialSurfaces, ['outer', 'materialFaces', 'hidden'], 'demo materialSurfaces')
  ok(typeof d1.name === 'string' && d1.name.trim().length > 0, 'demo name 非空')
  ok(typeof d1.description === 'string' && d1.description.trim().length > 0, 'demo description 非空')
  ok(typeof d1.validateParameters === 'function' && typeof d1.buildContribution === 'function', 'demo 两个纯函数齐全')
})

await group('02 注册表初态、隔离与只读', () => {
  const reg = A.createAdapterRegistry()
  const reg2 = A.createAdapterRegistry()
  ok(A.isAdapterRegistry(reg), 'createAdapterRegistry 返回值被 isAdapterRegistry 识别')
  ok(reg !== reg2, '两次 createAdapterRegistry 返回不同对象')
  ok(Object.isFrozen(reg), '注册表对象被冻结')
  deepEq(Object.keys(reg), [], '注册表对象无可枚举状态（状态在 WeakMap）')
  for (const invalid of [null, undefined, {}, [], Object.freeze({}), new Map(), 'x', 7, () => {}]) {
    eq(A.isAdapterRegistry(invalid), false, `isAdapterRegistry(${invalid === undefined ? 'undefined' : typeof invalid}) 为 false`)
    deepEq(A.listAdapters(invalid), [], '非法 registry 的 listAdapters → []')
    eq(A.hasAdapter(invalid, 'shaft'), false, '非法 registry 的 hasAdapter → false')
    eq(A.getAdapter(invalid, 'shaft'), undefined, '非法 registry 的 getAdapter → undefined')
  }
  deepEq(A.listAdapters(reg), ['shaft', 'gearBlank', 'standardPart', 'customProfile'], '初态 listAdapters = 四内建原顺序')
  deepEq(A.BUILTIN_ADAPTER_TYPES, A.listAdapters(reg), 'listAdapters 初态与 BUILTIN_ADAPTER_TYPES 一致')
  ok(!A.hasAdapter(reg, 'x-demo.widget'), '默认注册表不含 x-demo.widget')
  eq(A.getAdapter(reg, 'x-demo.widget'), undefined, '默认注册表 getAdapter(x-demo.widget) undefined')
  eq(A.hasAdapter(reg, 'Shaft'), false, 'hasAdapter 大小写敏感（Shaft 未注册）')
  eq(A.hasAdapter(reg, '__proto__'), false, 'hasAdapter(__proto__) 不命中原型')
  eq(A.hasAdapter(reg, null), false, 'hasAdapter(null) → false')
  eq(A.hasAdapter(reg, 42), false, 'hasAdapter(42) → false')
  eq(A.getAdapter(reg, null), undefined, 'getAdapter(null) → undefined')
  eq(A.getAdapter(reg, {}), undefined, 'getAdapter(对象) → undefined')

  const list1 = A.listAdapters(reg)
  const list2 = A.listAdapters(reg)
  ok(list1 !== list2, 'listAdapters 每次返回新数组')
  list1.push('x-hack.hack')
  deepEq(A.listAdapters(reg), ['shaft', 'gearBlank', 'standardPart', 'customProfile'], '改写 listAdapters 返回值不影响注册表')

  for (const type of A.BUILTIN_ADAPTER_TYPES) {
    ok(A.hasAdapter(reg, type), `hasAdapter(${type}) true`)
    const def = A.getAdapter(reg, type)
    ok(def !== null && typeof def === 'object', `getAdapter(${type}) 返回定义`)
    eq(def.type, type, `内建定义 type=${type}`)
    ok(Object.isFrozen(def), `${type} 定义深冻结`)
    ok(Object.isFrozen(def.compatibleVersions) && Object.isFrozen(def.supportsViews)
      && Object.isFrozen(def.supportsSections) && Object.isFrozen(def.materialSurfaces), `${type} 声明数组冻结`)
    deepEq(def.compatibleVersions, ['1.0'], `${type} compatibleVersions=['1.0']`)
    deepEq(def.supportsViews, ['front', 'top', 'end', 'section', 'detail'], `${type} 声明全部 5 视图`)
    deepEq(def.supportsSections, ['full', 'half', 'local', 'oblique', 'removed'], `${type} 声明全部 5 剖切`)
    deepEq(def.materialSurfaces, ['outer', 'materialFaces', 'hidden'], `${type} 声明全部 3 材料面`)
    deepEq(def.validateParameters({}, {}), [], `${type} validateParameters 恒返回 []`)
  }
  const shaftDef = A.getAdapter(reg, 'shaft')
  let mutationThrew = false
  try { shaftDef.supportsViews.push('top') } catch { mutationThrew = true }
  ok(mutationThrew, '改写 getAdapter 返回定义的数组会抛错')
  mutationThrew = false
  try { shaftDef.type = 'x-hack.hack' } catch { mutationThrew = true }
  ok(mutationThrew && A.getAdapter(reg, 'shaft').type === 'shaft', '改写 getAdapter 返回定义不生效')
  ok(A.getAdapter(reg, 'shaft') !== A.getAdapter(reg2, 'shaft'), '不同注册表的内建定义不共享对象')
  ok(A.getAdapter(reg, 'shaft').supportsViews !== A.getAdapter(reg2, 'shaft').supportsViews, '不同注册表的内建声明数组不共享引用')

  const regA = A.createAdapterRegistry()
  const regB = A.createAdapterRegistry()
  expectRegistrationOk(regA, demoDescriptor(), 'regA 注册 demo', 'x-demo.widget')
  deepEq(A.listAdapters(regA), ['shaft', 'gearBlank', 'standardPart', 'customProfile', 'x-demo.widget'], '注册后外部类型追加在四内建之后')
  deepEq(A.listAdapters(regB), ['shaft', 'gearBlank', 'standardPart', 'customProfile'], '另一注册表不受影响')
  eq(A.getAdapter(regB, 'x-demo.widget'), undefined, '另一注册表 getAdapter demo undefined')
  ok(A.hasAdapter(regA, 'x-demo.widget') && !A.hasAdapter(regB, 'x-demo.widget'), 'hasAdapter 按注册表隔离')
  expectRegistrationOk(regA, demoDescriptor({ type: 'x-demo.alpha' }), 'regA 注册 x-demo.alpha', 'x-demo.alpha')
  expectRegistrationOk(regA, demoDescriptor({ type: 'x-demo.beta' }), 'regA 注册 x-demo.beta', 'x-demo.beta')
  expectRegistrationOk(regA, demoDescriptor({ type: 'x-demo.gamma' }), 'regA 注册 x-demo.gamma', 'x-demo.gamma')
  deepEq(A.listAdapters(regA),
    ['shaft', 'gearBlank', 'standardPart', 'customProfile', 'x-demo.widget', 'x-demo.alpha', 'x-demo.beta', 'x-demo.gamma'],
    '外部类型按成功注册顺序排列')

  const original = demoDescriptor({ type: 'x-demo.orig', name: '原始名称' })
  const regC = newRegistryWith([original])
  original.supportsViews.push('top')
  original.compatibleVersions[0] = '9.9'
  original.materialSurfaces.pop()
  original.name = '被改写'
  original.type = 'x-demo.changed'
  const frozenC = A.getAdapter(regC, 'x-demo.orig')
  ok(frozenC !== undefined, '注册后改写原描述符不影响查找')
  deepEq(frozenC.supportsViews, ['front'], '注册后改写原 supportsViews 不影响快照')
  deepEq(frozenC.compatibleVersions, ['1.0'], '注册后改写原 compatibleVersions 不影响快照')
  eq(frozenC.name, '原始名称', '注册后改写原 name 不影响快照')
  deepEq(A.listAdapters(regC), ['shaft', 'gearBlank', 'standardPart', 'customProfile', 'x-demo.orig'], '注册后改写原 type 不影响注册表')
})

// =========================================================================== 03 注册非法（N-ADPT-03 四类 + 扩展）
await group('03 注册非法：N-ADPT-03 四类 + type/数组/未知字段/函数/词/一致性/元数据', () => {
  // ---- N-ADPT-03 ① duplicate-registration
  {
    const reg = A.createAdapterRegistry()
    expectRegistrationOk(reg, demoDescriptor(), 'N-ADPT-03 前置：注册 x-demo.widget', 'x-demo.widget')
    const firstDef = A.getAdapter(reg, 'x-demo.widget')
    expectRegistrationFailure(reg, demoDescriptor(), 'N-ADPT-03 ① duplicate-registration')
    ok(A.getAdapter(reg, 'x-demo.widget') === firstDef, 'N-ADPT-03 ① 重复失败不覆盖已注册定义')
  }
  // ---- N-ADPT-03 ② reserved-builtin-name
  {
    const reg = A.createAdapterRegistry()
    const before = A.getAdapter(reg, 'shaft')
    expectRegistrationFailure(reg, demoDescriptor({ type: 'shaft' }), 'N-ADPT-03 ② reserved-builtin-name=shaft')
    ok(A.getAdapter(reg, 'shaft') === before, 'N-ADPT-03 ② 失败后 shaft 仍是原内建定义')
    deepEq(A.listAdapters(reg), ['shaft', 'gearBlank', 'standardPart', 'customProfile'], 'N-ADPT-03 ② 旧/内建表不变')
  }
  // ---- N-ADPT-03 ③ missing-capability-declaration（逐个缺 + 全缺 + 显式 undefined）
  {
    const reg = A.createAdapterRegistry()
    for (const field of ['supportsViews', 'supportsSections', 'materialSurfaces']) {
      const def = demoDescriptor({ type: 'x-demo.badcap' })
      delete def[field]
      expectRegistrationFailure(reg, def, `N-ADPT-03 ③ missing ${field}`)
    }
    for (const field of ['supportsViews', 'supportsSections', 'materialSurfaces']) {
      expectRegistrationFailure(reg, demoDescriptor({ type: 'x-demo.badcap', [field]: undefined }), `N-ADPT-03 ③ ${field}=undefined`)
    }
    const allMissing = demoDescriptor({ type: 'x-demo.badcap' })
    delete allMissing.supportsViews
    delete allMissing.supportsSections
    delete allMissing.materialSurfaces
    expectRegistrationFailure(reg, allMissing, 'N-ADPT-03 ③ 三项能力声明全缺')
    deepEq(A.listAdapters(reg), ['shaft', 'gearBlank', 'standardPart', 'customProfile'], 'N-ADPT-03 ③ 失败后注册表不变')
  }
  // ---- N-ADPT-03 ④ invalid-parameter-version-range
  {
    const reg = A.createAdapterRegistry()
    const badVersions = [
      ['空数组', []], ['字符串', '1.0'], ['仅主版本', ['1']], ['重复', ['1.0', '1.0']],
      ['数字项', [1.0]], ['null 项', ['1.0', null]], ['三段式', ['1.0.0']], ['尾随空白', ['1.0 ']],
      ['v 前缀', ['v1.0']], ['范围表达式', ['>=1.0']], ['对象', { '1.0': true }], ['null', null],
    ]
    for (const [kind, value] of badVersions) {
      expectRegistrationFailure(reg, demoDescriptor({ type: 'x-demo.badver', compatibleVersions: value }),
        `N-ADPT-03 ④ invalid compatibleVersions（${kind}）`)
    }
    deepEq(A.listAdapters(reg), ['shaft', 'gearBlank', 'standardPart', 'customProfile'], 'N-ADPT-03 ④ 失败后注册表不变')
  }

  // ---- 非法 type 名
  {
    const reg = A.createAdapterRegistry()
    const badTypes = [
      ['pulley', 'pulley'], ['大写命名空间', 'x-Demo.widget'], ['缺适配器名', 'x-demo'],
      ['缺命名空间', 'x-.widget'], ['双点', 'x-demo..widget'], ['多点', 'x-demo.widget.x'],
      ['空串', ''], ['前导空白', ' x-demo.widget'], ['尾随空白', 'x-demo.widget '],
      ['大写适配器', 'x-demo.Widget'], ['大写 X', 'X-demo.widget'], ['数字开头段', 'x-9demo.widget'],
      ['连字符开头段', 'x--demo.widget'], ['非字符串 number', 123], ['null', null],
      ['undefined', undefined], ['对象', {}], ['数组', []], ['布尔', true],
    ]
    for (const [kind, type] of badTypes) {
      expectRegistrationFailure(reg, demoDescriptor({ type }), `非法 type 名（${kind}）`)
    }
    deepEq(A.listAdapters(reg), ['shaft', 'gearBlank', 'standardPart', 'customProfile'], '非法 type 全部失败后注册表不变')
  }
  // ---- 旧 11 型保留名 + 四个内建名（保留名集合 = 二者并集）
  {
    const reg = A.createAdapterRegistry()
    const legacy = ['gear', 'internalGear', 'rack', 'shaft', 'bolt', 'nut', 'washer', 'key', 'pin', 'bearing', 'spring']
    for (const type of legacy) {
      expectRegistrationFailure(reg, demoDescriptor({ type }), `旧 cad_part 保留名 ${type}`)
    }
    for (const type of ['gearBlank', 'standardPart', 'customProfile']) {
      expectRegistrationFailure(reg, demoDescriptor({ type }), `内建适配器保留名 ${type}`)
    }
    expectRegistrationFailure(reg, demoDescriptor({ type: ' GEAR ' }), '旧类型别名（trim+小写）也命中保留名')
    deepEq(A.listAdapters(reg), ['shaft', 'gearBlank', 'standardPart', 'customProfile'], '保留名失败后注册表不变')
    eq(A.getAdapter(reg, 'shaft').buildContribution.name, 'buildShaftContribution', 'shaft 仍是内建适配器（未被外部定义替换）')
  }
  // ---- 未知字段 / Symbol 键
  {
    const reg = A.createAdapterRegistry()
    for (const key of ['foo', 'declaredCapabilities', 'version', '$schema', 'capabilities', 'name2']) {
      expectRegistrationFailure(reg, { ...demoDescriptor(), [key]: true }, `未知字段 ${key}`)
    }
    const symbolDef = demoDescriptor()
    symbolDef[Symbol('extra')] = 1
    expectRegistrationFailure(reg, symbolDef, 'Symbol 键不属于冻结字段集合')
    deepEq(A.listAdapters(reg), ['shaft', 'gearBlank', 'standardPart', 'customProfile'], '未知字段失败后注册表不变')
  }
  // ---- 缺必需字段（逐个缺 + undefined）
  {
    const reg = A.createAdapterRegistry()
    for (const field of A.ADAPTER_DEFINITION_FIELDS) {
      const def = demoDescriptor({ type: 'x-demo.missing' })
      delete def[field]
      expectRegistrationFailure(reg, def, `缺必需字段 ${field}`)
      expectRegistrationFailure(reg, demoDescriptor({ type: 'x-demo.missing', [field]: undefined }), `必需字段 ${field}=undefined`)
    }
    deepEq(A.listAdapters(reg), ['shaft', 'gearBlank', 'standardPart', 'customProfile'], '缺字段失败后注册表不变')
  }
  // ---- validator / builder 非函数
  {
    const reg = A.createAdapterRegistry()
    for (const value of [null, 'x', {}, 42, []]) {
      expectRegistrationFailure(reg, demoDescriptor({ type: 'x-demo.nofn', validateParameters: value }), `validateParameters 非函数（${JSON.stringify(value)}）`)
      expectRegistrationFailure(reg, demoDescriptor({ type: 'x-demo.nofn', buildContribution: value }), `buildContribution 非函数（${JSON.stringify(value)}）`)
    }
    deepEq(A.listAdapters(reg), ['shaft', 'gearBlank', 'standardPart', 'customProfile'], '非函数失败后注册表不变')
  }
  // ---- 未知视图/剖切/材料面词、非数组、重复词
  {
    const reg = A.createAdapterRegistry()
    const badLists = [
      ['supportsViews', ['isometric']], ['supportsViews', ['front', 'front']], ['supportsViews', ['front', 3]],
      ['supportsViews', ['front', null]], ['supportsViews', 'front'], ['supportsViews', null], ['supportsViews', {}],
      ['supportsViews', ['front ']], ['supportsViews', ['FRONT']],
      ['supportsSections', ['quarter']], ['supportsSections', ['full', 'full']], ['supportsSections', 'full'],
      ['supportsSections', null], ['supportsSections', [1]],
      ['materialSurfaces', ['all']], ['materialSurfaces', ['outer', 'outer']], ['materialSurfaces', 'outer'],
      ['materialSurfaces', null], ['materialSurfaces', [{}]],
    ]
    for (const [field, value] of badLists) {
      expectRegistrationFailure(reg, demoDescriptor({ type: 'x-demo.badlist', [field]: value }),
        `能力数组非法 ${field}=${JSON.stringify(value)}`)
    }
    deepEq(A.listAdapters(reg), ['shaft', 'gearBlank', 'standardPart', 'customProfile'], '能力词失败后注册表不变')
  }
  // ---- 视图与剖切声明不一致
  {
    const reg = A.createAdapterRegistry()
    expectRegistrationFailure(reg, demoDescriptor({
      type: 'x-demo.mismatch', supportsViews: ['front', 'top'], supportsSections: ['full'],
    }), '声明剖切但不声明 section 视图')
    expectRegistrationFailure(reg, demoDescriptor({
      type: 'x-demo.mismatch', supportsViews: ['section'], supportsSections: [],
    }), '声明 section 视图但剖切为空')
    expectRegistrationFailure(reg, demoDescriptor({
      type: 'x-demo.mismatch', supportsViews: ['front', 'section'], supportsSections: [],
    }), '声明 front+section 但剖切为空')
    expectRegistrationFailure(reg, demoDescriptor({
      type: 'x-demo.mismatch', supportsViews: [], supportsSections: ['full'],
    }), '声明空视图但剖切非空')
    deepEq(A.listAdapters(reg), ['shaft', 'gearBlank', 'standardPart', 'customProfile'], '不一致声明失败后注册表不变')
  }
  // ---- name/description 元数据
  {
    const reg = A.createAdapterRegistry()
    for (const value of ['', '   ', 5, null, {}, []]) {
      expectRegistrationFailure(reg, demoDescriptor({ type: 'x-demo.meta', name: value }), `name 非法（${JSON.stringify(value)}）`)
      expectRegistrationFailure(reg, demoDescriptor({ type: 'x-demo.meta', description: value }), `description 非法（${JSON.stringify(value)}）`)
    }
    deepEq(A.listAdapters(reg), ['shaft', 'gearBlank', 'standardPart', 'customProfile'], '元数据失败后注册表不变')
    const noMeta = demoDescriptor({ type: 'x-demo.nometa' })
    delete noMeta.name
    delete noMeta.description
    expectRegistrationOk(reg, noMeta, 'name/description 可省略', 'x-demo.nometa')
  }
  // ---- 描述符本身非法 / getter 抛错 / 非法 registry
  {
    const reg = A.createAdapterRegistry()
    const notObjects = [null, undefined, [], 'x', 42, true, () => {}, new Date(), new Map()]
    for (const definition of notObjects) {
      expectRegistrationFailure(reg, definition, `非普通对象描述符（${definition === null ? 'null' : typeof definition}）`)
    }
    const throwing = { validateParameters: () => [], buildContribution: () => ({ geometries: [] }) }
    Object.defineProperty(throwing, 'type', { get() { throw new Error('SECRET-GETTER') }, enumerable: true })
    expectRegistrationFailure(reg, throwing, 'type getter 抛错 → 注册失败且不抛')
    const throwing2 = demoDescriptor({ type: 'x-demo.getter' })
    Object.defineProperty(throwing2, 'supportsViews', { get() { throw new Error('SECRET-GETTER-2') }, enumerable: true })
    expectRegistrationFailure(reg, throwing2, 'supportsViews getter 抛错 → 注册失败且不抛')
    let caught = null
    try { A.registerAdapter(reg, throwing) } catch (error) { caught = error }
    ok(caught === null, 'getter 抛错不外泄为普通异常')
    const invalidResult = A.registerAdapter(null, demoDescriptor())
    ok(invalidResult.ok === false && invalidResult.errorCount === 1, '非法 registry(null) 注册失败 errorCount=1')
    checkError(invalidResult.errors[0], { code: 'INVALID_ADAPTER_REGISTRATION', path: '' }, '非法 registry(null) 注册')
    const invalidResult2 = A.registerAdapter({}, demoDescriptor())
    ok(invalidResult2.ok === false && invalidResult2.errorCount === 1, '非法 registry({}) 注册失败 errorCount=1')
    checkError(invalidResult2.errors[0], { code: 'INVALID_ADAPTER_REGISTRATION', path: '' }, '非法 registry({}) 注册')
    deepEq(A.listAdapters(reg), ['shaft', 'gearBlank', 'standardPart', 'customProfile'], '描述符非法失败后注册表不变')
  }
  // ---- 失败后仍可成功注册（同一 registry 可继续使用）
  {
    const reg = A.createAdapterRegistry()
    expectRegistrationFailure(reg, demoDescriptor({ type: 'x-demo.bad', compatibleVersions: [] }), '失败一次（空版本数组）')
    expectRegistrationOk(reg, demoDescriptor({ type: 'x-demo.good' }), '失败后成功注册 x-demo.good', 'x-demo.good')
    deepEq(A.listAdapters(reg), ['shaft', 'gearBlank', 'standardPart', 'customProfile', 'x-demo.good'], '失败后成功注册追加在末尾')
  }
  // ---- 合法但显式空的能力声明（lead 裁定：注册成功但不授予任何能力）
  {
    const reg = A.createAdapterRegistry()
    const emptyDef = demoDescriptor({
      type: 'x-demo.empty', supportsViews: [], supportsSections: [], materialSurfaces: [],
    })
    expectRegistrationOk(reg, emptyDef, '空能力声明（三项均为 []）注册成功', 'x-demo.empty')
    deepEq(A.declaredCapabilitiesOf(emptyDef), [], '空能力声明不授予任何能力词')
    const check = A.checkAdapterCapabilities(emptyDef, makeView('view:empty-front', 'front', ['inst:x']))
    eq(check.ok, false, '空能力声明对 front 协商失败')
    deepEq(check.missing, ['view:front', 'visible:outer', 'visible:materialFaces', 'visible:hidden'], '空能力声明 missing 为全部 required')
    const project = gen10()
    project.partDefinitions[0].type = 'x-demo.empty'
    const result = A.validateProjectAdapters(project, { registry: reg })
    ok(result.ok === false && result.errorCount === 1, '空能力声明项目校验失败且仅 1 条')
    checkError(result.errors[0], {
      code: 'PART_CAPABILITY_UNSUPPORTED', path: '/views/0', objectId: 'view:e1-front',
    }, '空能力声明项目的能力错误')
    ok(result.errors[0].message.includes('view:front') && result.errors[0].message.includes('visible:outer')
      && result.errors[0].message.includes('x-demo.empty'), '能力错误列出全部缺失词与适配器类型')
    ok(A.validateProjectAdapters(project, { registry: reg }).errorCount === 1, '空能力声明重复校验仍 1 条')
  }
})


// =========================================================================== 04 能力推导与协商
await group('04 能力推导与协商（14 词、全视图/剖切/材料面）', () => {
  const TOKENS = [
    'view:front', 'view:top', 'view:end', 'view:section', 'view:detail',
    'section:full', 'section:half', 'section:local', 'section:oblique', 'section:removed',
    'detail:enlarge', 'visible:outer', 'visible:materialFaces', 'visible:hidden',
  ]
  deepEq([...COMPOSITION_CAPABILITY_TOKENS], TOKENS, '14 词冻结顺序与 -11 一致')
  const reg = A.createAdapterRegistry()
  for (const type of A.BUILTIN_ADAPTER_TYPES) {
    deepEq(A.declaredCapabilitiesOf(A.getAdapter(reg, type)), TOKENS, `内建 ${type} 声明全部 14 词（按冻结顺序）`)
  }
  deepEq(A.declaredCapabilitiesOf(createDemoWidgetAdapter()),
    ['view:front', 'visible:outer', 'visible:materialFaces', 'visible:hidden'], 'demo 推导词：front + 三种可见面')
  deepEq(A.declaredCapabilitiesOf({ supportsViews: ['detail'] }), ['view:detail', 'detail:enlarge'], 'detail 自动附带 detail:enlarge')
  deepEq(A.declaredCapabilitiesOf({ supportsViews: ['top', 'front'] }), ['view:front', 'view:top'], 'supportsViews 顺序被冻结词序归一')
  deepEq(A.declaredCapabilitiesOf({ supportsSections: ['half', 'full'] }), ['section:full', 'section:half'], 'supportsSections 映射并按冻结词序')
  deepEq(A.declaredCapabilitiesOf({ materialSurfaces: ['hidden', 'outer'] }), ['visible:outer', 'visible:hidden'], 'materialSurfaces 映射并按冻结词序')
  deepEq(A.declaredCapabilitiesOf({
    supportsViews: ['front', 'bogus', 'front', 3, null, 'detail'],
    supportsSections: ['full', 'nope', 'full'],
    materialSurfaces: ['outer', 'nope', 7],
    declaredCapabilities: ['view:top', 'section:half'],
  }), ['view:front', 'view:detail', 'section:full', 'detail:enlarge', 'visible:outer'], '未知词/标签词/重复词/非字符串容错，且不读 declaredCapabilities')
  for (const bad of [null, undefined, 42, 'x', {}, { supportsViews: 'front' }, { supportsSections: null }, { materialSurfaces: 3 }]) {
    deepEq(A.declaredCapabilitiesOf(bad), [], '非法/畸形 definition → 空能力数组')
  }
  const derived = A.declaredCapabilitiesOf(createDemoWidgetAdapter())
  derived.push('view:top')
  deepEq(A.declaredCapabilitiesOf(createDemoWidgetAdapter()),
    ['view:front', 'visible:outer', 'visible:materialFaces', 'visible:hidden'], 'declaredCapabilitiesOf 返回新数组（改写不影响下次）')

  // ---- requiredAdapterCapabilities：与 -11 compositionCapabilitiesFor 完全同源
  const front = makeView('view:front-a', 'front', ['inst:a'])
  const top = makeView('view:top-a', 'top', ['inst:a'])
  const end = makeView('view:end-a', 'end', ['inst:a'])
  deepEq(A.requiredAdapterCapabilities(front), ['view:front', 'visible:outer', 'visible:materialFaces', 'visible:hidden'], 'front required')
  deepEq(A.requiredAdapterCapabilities(top), ['view:top', 'visible:outer', 'visible:materialFaces', 'visible:hidden'], 'top required')
  deepEq(A.requiredAdapterCapabilities(end), ['view:end', 'visible:outer', 'visible:materialFaces', 'visible:hidden'], 'end required')
  const sectionViews = {}
  for (const kind of A.ADAPTER_SECTION_KINDS) {
    const view = makeSectionView(`view:section-${kind}`, ['inst:a'], kind)
    sectionViews[kind] = view
    deepEq(A.requiredAdapterCapabilities(view),
      ['view:section', `section:${kind}`, 'visible:outer', 'visible:materialFaces', 'visible:hidden'],
      `section(${kind}) required`)
    deepEq(A.requiredAdapterCapabilities(view), compositionCapabilitiesFor(view), `section(${kind}) 与 compositionCapabilitiesFor 相等`)
  }
  const detail = makeDetailView('view:detail-a', ['inst:a'], 'view:front-a')
  deepEq(A.requiredAdapterCapabilities(detail),
    ['view:detail', 'detail:enlarge', 'visible:outer', 'visible:materialFaces', 'visible:hidden'], 'detail required 含 detail:enlarge')
  deepEq(A.requiredAdapterCapabilities(detail), compositionCapabilitiesFor(detail), 'detail 与 compositionCapabilitiesFor 相等')
  ok(A.requiredAdapterCapabilities(front) !== A.requiredAdapterCapabilities(front), 'requiredAdapterCapabilities 每次返回新数组')
  const reqMut = A.requiredAdapterCapabilities(front)
  reqMut.push('view:top')
  deepEq(A.requiredAdapterCapabilities(front), ['view:front', 'visible:outer', 'visible:materialFaces', 'visible:hidden'], '改写 required 返回值不影响下次')

  // ---- 非法 view 沿用 -11 ViewError
  const badViews = [
    ['null', null, 'INVALID_FIELD_TYPE'], ['空对象', {}, 'INVALID_FIELD_TYPE'],
    ['未知 kind', { kind: 'isometric' }, 'INVALID_FIELD_VALUE'],
    ['section 缺配置', { kind: 'section' }, 'INVALID_FIELD_TYPE'],
    ['section.kind 未知', { kind: 'section', section: { kind: 'quarter' } }, 'INVALID_FIELD_VALUE'],
    ['detail 缺配置', { kind: 'detail' }, 'INVALID_FIELD_TYPE'],
    ['detail.sourceViewRef 空串', { kind: 'detail', detail: { sourceViewRef: '', center: [0, 0], radiusMm: 1 } }, 'INVALID_FIELD_VALUE'],
  ]
  for (const [label, view, code] of badViews) {
    const err1 = throwsSync(() => A.requiredAdapterCapabilities(view), (error) => error instanceof ViewError && error.code === code,
      `requiredAdapterCapabilities(${label}) 抛 ViewError(${code})`)
    eq(err1.path, '', `requiredAdapterCapabilities(${label}) 的 ViewError path 为空`)
    const err2 = throwsSync(() => A.checkAdapterCapabilities(createDemoWidgetAdapter(), view),
      (error) => error instanceof ViewError && error.code === code, `checkAdapterCapabilities(${label}) 沿用 ViewError(${code})`)
    ok(err2 instanceof ViewError, 'checkAdapterCapabilities 抛出的也是 ViewError')

    // ---- 合法视图上的协商
  }
  for (const view of [front, top, end, detail, ...Object.values(sectionViews)]) {
    const result = A.checkAdapterCapabilities(A.getAdapter(reg, 'shaft'), view)
    eq(result.ok, true, `内建 shaft 对 ${view.id} 协商通过`)
    deepEq(result.missing, [], `内建 shaft 对 ${view.id} missing=[]`)
    deepEq(result.required, compositionCapabilitiesFor(view), `内建 shaft 对 ${view.id} required 正确`)
  }
  const demo = createDemoWidgetAdapter()
  const demoFront = A.checkAdapterCapabilities(demo, front)
  eq(demoFront.ok, true, 'demo 对 front 通过')
  deepEq(demoFront.missing, [], 'demo front missing=[]')
  deepEq(demoFront.required, ['view:front', 'visible:outer', 'visible:materialFaces', 'visible:hidden'], 'demo front required')
  const demoTop = A.checkAdapterCapabilities(demo, top)
  eq(demoTop.ok, false, 'demo 对 top 拒绝')
  deepEq(demoTop.missing, ['view:top'], 'demo 对 top 仅缺 view:top')
  deepEq(A.checkAdapterCapabilities(demo, end).missing, ['view:end'], 'demo 对 end 缺 view:end')
  deepEq(A.checkAdapterCapabilities(demo, sectionViews.full).missing, ['view:section', 'section:full'], 'demo 对 section(full) 缺 view:section + section:full')
  deepEq(A.checkAdapterCapabilities(demo, sectionViews.half).missing, ['view:section', 'section:half'], 'demo 对 section(half) 缺 view:section + section:half')
  deepEq(A.checkAdapterCapabilities(demo, detail).missing, ['view:detail', 'detail:enlarge'], 'demo 对 detail 缺 view:detail + detail:enlarge')

  const allViews = ['front', 'top', 'end', 'section', 'detail']
  const allSections = ['full', 'half', 'local', 'oblique', 'removed']
  const capDef = (overrides) => ({ supportsViews: allViews, supportsSections: allSections, materialSurfaces: ['outer', 'materialFaces', 'hidden'], ...overrides })
  const noHidden = capDef({ materialSurfaces: ['outer', 'materialFaces'] })
  deepEq(A.checkAdapterCapabilities(noHidden, front).missing, ['visible:hidden'], '缺 visible:hidden 的精确 missing')
  eq(A.checkAdapterCapabilities(noHidden, front).ok, false, '缺 visible:hidden → ok:false')
  deepEq(A.checkAdapterCapabilities(noHidden, sectionViews.full).missing, ['visible:hidden'], '缺 visible:hidden 对 section(full) 同样缺')
  deepEq(A.checkAdapterCapabilities(capDef({ materialSurfaces: ['outer', 'hidden'] }), front).missing, ['visible:materialFaces'], '缺 visible:materialFaces 的精确 missing')
  deepEq(A.checkAdapterCapabilities(capDef({ materialSurfaces: ['materialFaces', 'hidden'] }), front).missing, ['visible:outer'], '缺 visible:outer 的精确 missing')
  const onlyFull = capDef({ supportsSections: ['full'] })
  deepEq(A.checkAdapterCapabilities(onlyFull, sectionViews.half).missing, ['section:half'], '缺 section:half 的精确 missing')
  deepEq(A.checkAdapterCapabilities(onlyFull, sectionViews.local).missing, ['section:local'], '缺 section:local 的精确 missing')
  eq(A.checkAdapterCapabilities(onlyFull, sectionViews.full).ok, true, '只声明 full 对 section(full) 通过')
  const noDetail = capDef({ supportsViews: ['front', 'top', 'end', 'section'] })
  deepEq(A.checkAdapterCapabilities(noDetail, detail).missing, ['view:detail', 'detail:enlarge'], '缺 detail 时同时缺 view:detail 与 detail:enlarge')
  for (const bad of [null, undefined, 'x', 42, {}, { supportsViews: 'front' }]) {
    const result = A.checkAdapterCapabilities(bad, front)
    eq(result.ok, false, '非法 definition 视作空能力集合 → ok:false')
    deepEq(result.missing, ['view:front', 'visible:outer', 'visible:materialFaces', 'visible:hidden'], '非法 definition → missing=required')
  }
  const mutable = A.checkAdapterCapabilities(demo, front)
  mutable.required.push('x')
  mutable.missing.push('x')
  deepEq(A.checkAdapterCapabilities(demo, front).required, ['view:front', 'visible:outer', 'visible:materialFaces', 'visible:hidden'], 'check 结果数组为新建（改写 required 不影响下次）')
  deepEq(A.checkAdapterCapabilities(demo, front).missing, [], 'check 结果数组为新建（改写 missing 不影响下次）')
})

// =========================================================================== 05 版本协商（N-ADPT-01 + 外部精确匹配）
await group('05 版本：N-ADPT-01 内建原样透传 + 外部精确匹配', () => {
  const reg = demoRegistry()
  // ---- N-ADPT-01：内建 shaft parameterVersion 1.1，数据层先拒绝并原样透传
  const versionFixture = cloneValue(NEG05_FIXTURES['adapter-version-incompatible.json'])
  eq(versionFixture.partDefinitions[0].parameterVersion, '1.1', 'N-ADPT-01 夹具内建 shaft 版本 1.1')
  const base = validateViewCombinations(versionFixture, { registeredAdapters: A.listAdapters(reg) })
  ok(base.ok === false, 'N-ADPT-01 数据层/视图组合先失败')
  const result = A.validateProjectAdapters(versionFixture, { registry: reg })
  deepEq(result, base, 'N-ADPT-01 结果与 validateViewCombinations 原样一致（不追加/不改写）')
  eq(result.errorCount, 1, 'N-ADPT-01 errorCount=1')
  eq(result.errors.length, 1, 'N-ADPT-01 无追加错误')
  checkError(result.errors[0], {
    code: 'ADAPTER_VERSION_INCOMPATIBLE', path: '/partDefinitions/0/parameterVersion', objectId: 'part:e1-shaft-version',
  }, 'N-ADPT-01 错误')
  checkHasNoIrOrCounts(result, 'N-ADPT-01 validate')
  const buildResult = A.buildAdapterIR(versionFixture, { registry: reg })
  deepEq(buildResult, base, 'N-ADPT-01 buildAdapterIR 原样透传失败结果')
  checkHasNoIrOrCounts(buildResult, 'N-ADPT-01 build')

  // ---- 其余内建类型版本不兼容 / 语法错均由数据层先拒绝并原样透传
  const mkBuiltin = (part) => projectShell({
    parts: [part],
    instances: [makeInstance('inst:only', part.id)],
    views: [makeView('view:a-front', 'front', ['inst:only'])],
  })
  for (const [type, part, code] of [
    ['gearBlank', gearBlankPart('part:gear-v'), 'ADAPTER_VERSION_INCOMPATIBLE'],
    ['standardPart', standardPart('part:standard-v'), 'ADAPTER_VERSION_INCOMPATIBLE'],
    ['customProfile', customProfilePart('part:plate-v'), 'ADAPTER_VERSION_INCOMPATIBLE'],
  ]) {
    part.parameterVersion = '2.0'
    const raw = mkBuiltin(part)
    const data = validateViewCombinations(raw, { registeredAdapters: A.listAdapters(reg) })
    const res = A.validateProjectAdapters(raw, { registry: reg })
    deepEq(res, data, `内建 ${type} 版本 2.0 由数据层失败并原样透传`)
    eq(res.ok, false, `内建 ${type} 版本 2.0 失败`)
    eq(res.errors[0].code, code, `内建 ${type} 版本 2.0 → ${code}`)
    eq(res.errors[0].path, '/partDefinitions/0/parameterVersion', `内建 ${type} 版本路径`)
    eq(res.errors[0].objectId, part.id, `内建 ${type} 版本 objectId`)
  }
  {
    const part = customProfilePart('part:plate-badver')
    part.parameterVersion = '1.0.0'
    const raw = mkBuiltin(part)
    const data = validateViewCombinations(raw, { registeredAdapters: A.listAdapters(reg) })
    const res = A.validateProjectAdapters(raw, { registry: reg })
    deepEq(res, data, '内建类型版本语法错（1.0.0）由数据层失败并原样透传')
    eq(res.ok, false, '内建类型版本语法错（1.0.0）失败')
    eq(res.errors[0].code, 'INVALID_FIELD_VALUE', '版本语法错 → 数据层 INVALID_FIELD_VALUE')
    ok(res.errors.every((error) => error.code !== 'ADAPTER_VERSION_INCOMPATIBLE'), '版本语法错不再追加适配器版本错误')
  }

  // ---- 外部 demo：基础校验通过，协议层字符串精确匹配拒绝
  for (const version of ['1.1', '01.0', '2.0', '10.0']) {
    const raw = gen10()
    raw.partDefinitions[0].parameterVersion = version
    const baseExt = validateViewCombinations(raw, { registeredAdapters: A.listAdapters(reg) })
    ok(baseExt.ok === true, `外部 demo parameterVersion=${version} 基础校验通过（语法合法）`)
    const res = A.validateProjectAdapters(raw, { registry: reg })
    ok(res.ok === false, `外部 demo parameterVersion=${version} 协议拒绝`)
    eq(res.errorCount, 1, `外部 demo parameterVersion=${version} errorCount=1`)
    eq(res.errors.length, 1, `外部 demo parameterVersion=${version} 恰 1 条`)
    checkError(res.errors[0], {
      code: 'ADAPTER_VERSION_INCOMPATIBLE', path: '/partDefinitions/0/parameterVersion', objectId: 'part:demo-widget',
    }, `外部 demo parameterVersion=${version} 错误`)
    ok(res.errors[0].hint.includes('1.0'), '版本错误 hint 列出兼容版本 1.0')
    const buildRes = A.buildAdapterIR(raw, { registry: reg })
    deepEq(buildRes, res, '外部版本失败：buildAdapterIR 原样透传')
    checkHasNoIrOrCounts(buildRes, '外部版本失败 build')
  }
  {
    const raw = gen10()
    raw.partDefinitions[0].parameterVersion = '1.0'
    const okRes = A.validateProjectAdapters(raw, { registry: reg })
    eq(okRes.ok, true, '外部 demo parameterVersion=1.0 通过')
  }

  // ---- 自建 compatibleVersions:['1.1'] 精确接受；多版本成员
  {
    const regV11 = newRegistryWith([demoDescriptor({ type: 'x-demo.v11', compatibleVersions: ['1.1'] })])
    const raw = gen10()
    raw.partDefinitions[0].type = 'x-demo.v11'
    raw.partDefinitions[0].parameterVersion = '1.1'
    const okRes = A.validateProjectAdapters(raw, { registry: regV11 })
    eq(okRes.ok, true, "compatibleVersions:['1.1'] 接受 parameterVersion='1.1'")
    const other = cloneValue(raw)
    other.partDefinitions[0].parameterVersion = '1.0'
    const bad = A.validateProjectAdapters(other, { registry: regV11 })
    eq(bad.ok, false, '同一适配器对 1.0 拒绝')
    checkError(bad.errors[0], {
      code: 'ADAPTER_VERSION_INCOMPATIBLE', path: '/partDefinitions/0/parameterVersion', objectId: 'part:demo-widget',
    }, "compatibleVersions:['1.1'] 拒绝 1.0")
    const regMulti = newRegistryWith([demoDescriptor({ type: 'x-demo.multi', compatibleVersions: ['1.0', '1.1', '2.3'] })])
    for (const version of ['1.0', '1.1', '2.3']) {
      const candidate = gen10()
      candidate.partDefinitions[0].type = 'x-demo.multi'
      candidate.partDefinitions[0].parameterVersion = version
      eq(A.validateProjectAdapters(candidate, { registry: regMulti }).ok, true, `多版本成员 ${version} 接受（精确匹配）`)
    }
    for (const version of ['1.2', '2.30', '2.3.0']) {
      const candidate = gen10()
      candidate.partDefinitions[0].type = 'x-demo.multi'
      candidate.partDefinitions[0].parameterVersion = version
      if (version === '2.3.0') {
        const baseErr = A.validateProjectAdapters(candidate, { registry: regMulti })
        eq(baseErr.errors[0].code, 'INVALID_FIELD_VALUE', '三段式版本由数据层语法拒绝')
      } else {
        eq(A.validateProjectAdapters(candidate, { registry: regMulti }).errors[0].code, 'ADAPTER_VERSION_INCOMPATIBLE', `多版本成员不匹配 ${version} → ADAPTER_VERSION_INCOMPATIBLE`)
      }
    }
  }
})


// =========================================================================== 06 外部参数合同（demo）+ 校验器失败关闭
await group('06 demo 参数合同：精确 code/path/objectId、多错排序、校验器失败关闭', () => {
  const reg = demoRegistry()
  const OBJECT_ID = 'part:demo-widget'
  const P = '/partDefinitions/0/parameters'

  // ---- 直接调用 demo.validateParameters：合法返回 []；非对象返回 1 条 INVALID_FIELD_TYPE @ ''
  const directDemo = createDemoWidgetAdapter()
  deepEq(directDemo.validateParameters(validDemoParams(), { type: 'x-demo.widget', parameterVersion: '1.0' }), [], 'demo.validateParameters 对 GEN-P10 参数返回 []')
  for (const bad of [null, undefined, [], 'x', 42]) {
    const issues = directDemo.validateParameters(bad, {})
    ok(Array.isArray(issues) && issues.length === 1, 'demo.validateParameters 非对象 → 1 条问题')
    eq(issues[0].code, 'INVALID_FIELD_TYPE', '非对象 parameters → INVALID_FIELD_TYPE')
    eq(issues[0].path, '', '非对象 parameters 的问题 path 为相对根 ""')
    ok(typeof issues[0].message === 'string' && issues[0].message.length > 0 && typeof issues[0].hint === 'string' && issues[0].hint.length > 0, '非对象 parameters 问题 message/hint 非空')
  }

  /** 校验一个被改动的 GEN-P10 参数对象；返回 validateProjectAdapters 结果。 */
  function validateMutated(label, mutate, expected) {
    const raw = gen10()
    mutate(raw.partDefinitions[0].parameters)
    const res = A.validateProjectAdapters(raw, { registry: reg })
    if (expected.length === 0) {
      ok(res.ok === true && res.errorCount === undefined && Array.isArray(res.errors) && res.errors.length === 0,
        `${label}: 合法 → ok:true / errors:[]`)
      return res
    }
    ok(res.ok === false, `${label}: 拒绝`)
    eq(res.errorCount, expected.length, `${label}: errorCount=${expected.length}`)
    eq(res.errors.length, expected.length, `${label}: errors.length=${expected.length}`)
    checkHasNoIrOrCounts(res, `${label} validate`)
    const sortedExpected = sortErrors(expected.map((item) => ({
      code: item.code, path: item.path, objectId: item.objectId ?? '', message: 'm', hint: 'h',
    }))).map((item) => ({ code: item.code, path: item.path }))
    deepEq(res.errors.map((item) => ({ code: item.code, path: item.path })), sortedExpected, `${label}: 错误按 sortErrors 顺序（code/path 序列）`)
    const orderedExpected = sortedExpected.map((item) => expected.find((candidate) => (
      candidate.code === item.code && candidate.path === item.path
    )))
    for (let i = 0; i < orderedExpected.length; i += 1) {
      checkError(res.errors[i], orderedExpected[i], `${label} #${i + 1}`)
    }
    return res
  }
  const err = (code, path) => ({ code, path, objectId: OBJECT_ID })

  validateMutated('额外键 extra', (p) => { p.extra = 1 }, [err('UNKNOWN_FIELD', `${P}/extra`)])
  validateMutated('额外键 a/b（指针转义）', (p) => { p['a/b'] = 1 }, [err('UNKNOWN_FIELD', `${P}/a~1b`)])
  validateMutated('额外键 a~b（指针转义）', (p) => { p['a~b'] = 1 }, [err('UNKNOWN_FIELD', `${P}/a~0b`)])
  validateMutated('额外键多个 + 转义排序', (p) => { p['a/b'] = 1; p['a~b'] = 2; p.extra = 3 },
    [err('UNKNOWN_FIELD', `${P}/a~0b`), err('UNKNOWN_FIELD', `${P}/a~1b`), err('UNKNOWN_FIELD', `${P}/extra`)])
  validateMutated('缺 outer', (p) => { delete p.outer }, [err('DRAWING_DATA_INCOMPLETE', `${P}/outer`)])
  validateMutated('outer=null', (p) => { p.outer = null }, [err('DRAWING_DATA_INCOMPLETE', `${P}/outer`)])
  validateMutated('缺 mountingHoles', (p) => { delete p.mountingHoles }, [err('DRAWING_DATA_INCOMPLETE', `${P}/mountingHoles`)])
  validateMutated('mountingHoles=null', (p) => { p.mountingHoles = null }, [err('DRAWING_DATA_INCOMPLETE', `${P}/mountingHoles`)])
  validateMutated('缺 finish', (p) => { delete p.finish }, [err('DRAWING_DATA_INCOMPLETE', `${P}/finish`)])
  validateMutated('finish=null', (p) => { p.finish = null }, [err('DRAWING_DATA_INCOMPLETE', `${P}/finish`)])
  validateMutated('outer 非数组（字符串）', (p) => { p.outer = 'x' }, [err('INVALID_FIELD_TYPE', `${P}/outer`)])
  validateMutated('outer 非数组（对象）', (p) => { p.outer = {} }, [err('INVALID_FIELD_TYPE', `${P}/outer`)])
  validateMutated('outer 空数组（点数不足）', (p) => { p.outer = [] }, [err('INVALID_FIELD_VALUE', `${P}/outer`)])
  validateMutated('outer 仅 1 点', (p) => { p.outer = [[0, 0]] }, [err('INVALID_FIELD_VALUE', `${P}/outer`)])
  validateMutated('outer 仅 2 点', (p) => { p.outer = [[0, 0], [1, 1]] }, [err('INVALID_FIELD_VALUE', `${P}/outer`)])
  validateMutated('outer[1] 是字符串', (p) => { p.outer[1] = 'x' }, [err('INVALID_FIELD_TYPE', `${P}/outer/1`)])
  validateMutated('outer[1] 长度 3', (p) => { p.outer[1] = [60, 0, 0] }, [err('INVALID_FIELD_TYPE', `${P}/outer/1`)])
  validateMutated('outer[1] 分量字符串', (p) => { p.outer[1] = [60, '0'] }, [err('INVALID_FIELD_TYPE', `${P}/outer/1`)])
  validateMutated('outer[1] 分量 NaN', (p) => { p.outer[1] = [60, NaN] }, [err('INVALID_FIELD_VALUE', `${P}/outer/1`)])
  validateMutated('outer[1] 分量 Infinity', (p) => { p.outer[1] = [Infinity, 0] }, [err('INVALID_FIELD_VALUE', `${P}/outer/1`)])
  validateMutated('mountingHoles 非数组', (p) => { p.mountingHoles = 'x' }, [err('INVALID_FIELD_TYPE', `${P}/mountingHoles`)])
  validateMutated('mountingHoles 对象', (p) => { p.mountingHoles = {} }, [err('INVALID_FIELD_TYPE', `${P}/mountingHoles`)])
  validateMutated('mountingHoles[0] 字符串', (p) => { p.mountingHoles = ['x'] }, [err('INVALID_FIELD_TYPE', `${P}/mountingHoles/0`)])
  validateMutated('mountingHoles[0] 长度 3', (p) => { p.mountingHoles = [[1, 2, 3]] }, [err('INVALID_FIELD_TYPE', `${P}/mountingHoles/0`)])
  validateMutated('mountingHoles[0] NaN', (p) => { p.mountingHoles = [[NaN, 0]] }, [err('INVALID_FIELD_VALUE', `${P}/mountingHoles/0`)])
  validateMutated('mountingHoles[1] Infinity', (p) => { p.mountingHoles = [[1, 1], [Infinity, 2]] }, [err('INVALID_FIELD_VALUE', `${P}/mountingHoles/1`)])
  validateMutated('finish 数字', (p) => { p.finish = 5 }, [err('INVALID_FIELD_TYPE', `${P}/finish`)])
  validateMutated('finish 空串', (p) => { p.finish = '' }, [err('INVALID_FIELD_VALUE', `${P}/finish`)])
  validateMutated('finish 纯空白', (p) => { p.finish = '   ' }, [err('INVALID_FIELD_VALUE', `${P}/finish`)])
  validateMutated('mountingHoles=[] 合法（显式无孔）', (p) => { p.mountingHoles = [] }, [])
  validateMutated('finish 首尾空白仍非空 → 合法', (p) => { p.finish = '  anodized  ' }, [])
  validateMutated('outer 合法但多一个未知键 + 缺 finish + 点数不足', (p) => {
    p.outer = [[0, 0]]; delete p.finish; p.zzz = 1
  }, [
    err('UNKNOWN_FIELD', `${P}/zzz`), err('DRAWING_DATA_INCOMPLETE', `${P}/finish`), err('INVALID_FIELD_VALUE', `${P}/outer`),
  ])
  validateMutated('多字段多错误（未知键/类型/点数/空串）', (p) => {
    p.outer = 'x'; p.mountingHoles = [null]; p.finish = ''; p.bad = true
  }, [
    err('UNKNOWN_FIELD', `${P}/bad`), err('INVALID_FIELD_VALUE', `${P}/finish`),
    err('INVALID_FIELD_TYPE', `${P}/mountingHoles/0`), err('INVALID_FIELD_TYPE', `${P}/outer`),
  ])
  validateMutated('同字段多个点错误全部保留', (p) => {
    p.outer = [[0, 0], [NaN, 0], 'x', [60, 25]]
  }, [err('INVALID_FIELD_VALUE', `${P}/outer/1`), err('INVALID_FIELD_TYPE', `${P}/outer/2`)])

  // ---- 04 external-adapter-valid.json：数据层开放负载正例；协议层注册 demo 后由 demo 参数合同拒绝
  {
    const ext = load04('external-adapter-valid.json')
    const data = validateProject(ext, { registeredAdapters: ['x-demo.widget'] })
    ok(data.ok === true && data.errors.length === 0, '04 external-adapter-valid：数据层 validateProject（显式注册）仍 ok')
    ok(validateViewCombinations(ext, { registeredAdapters: ['x-demo.widget'] }).ok === true, '04 external-adapter-valid：validateViewCombinations ok')
    const res = A.validateProjectAdapters(ext, { registry: reg })
    ok(res.ok === false, '04 external-adapter-valid：协议模式注册 demo 后拒绝（参数合同归适配器）')
    eq(res.errorCount, 3, '04 external-adapter-valid：协议模式恰 3 条错误')
    checkError(res.errors[0], { code: 'DRAWING_DATA_INCOMPLETE', path: `${P}/mountingHoles`, objectId: OBJECT_ID }, '04 外部夹具缺 mountingHoles')
    checkError(res.errors[1], { code: 'DRAWING_DATA_INCOMPLETE', path: `${P}/outer`, objectId: OBJECT_ID }, '04 外部夹具缺 outer')
    checkError(res.errors[2], { code: 'UNKNOWN_FIELD', path: `${P}/profile`, objectId: OBJECT_ID }, '04 外部夹具未知 profile')
    ok(res.errors[2].message.includes('profile'), '04 外部夹具错误说明未知键 profile')
    ok(A.buildAdapterIR(ext, { registry: reg }).ok === false, '04 external-adapter-valid：buildAdapterIR 失败（无 ir）')
    checkHasNoIrOrCounts(A.buildAdapterIR(ext, { registry: reg }), '04 external-adapter-valid build')
  }

  // ---- 多个零件的错误按规范化下标分别定位
  {
    const raw = gen10()
    const secondPart = demoPart('part:demo-widget-2', { outer: [[0, 0]], mountingHoles: 'nope', finish: 'ok' })
    secondPart.sourceRef = 'src:fixture-confirmed' // GEN-P10 的来源 ID
    raw.partDefinitions.push(secondPart)
    raw.instances.push(makeInstance('inst:demo-widget-02', 'part:demo-widget-2'))
    raw.views[0].instanceRefs.push('inst:demo-widget-02')
    const res = A.validateProjectAdapters(raw, { registry: reg })
    ok(res.ok === false, '两零件（其一参数非法）→ 拒绝')
    eq(res.errorCount, 2, '两零件错误恰 2 条（合法零件不报）')
    checkError(res.errors[0], { code: 'INVALID_FIELD_TYPE', path: '/partDefinitions/1/parameters/mountingHoles', objectId: 'part:demo-widget-2' }, '第二零件 mountingHoles 类型错')
    checkError(res.errors[1], { code: 'INVALID_FIELD_VALUE', path: '/partDefinitions/1/parameters/outer', objectId: 'part:demo-widget-2' }, '第二零件 outer 点数不足')
    ok(res.errors.every((item) => item.objectId === 'part:demo-widget-2'), '错误只归属第二零件（规范化下标 1）')
  }

  // ---- 自有键 "__proto__" 作为未知键保留并参与哈希（不污染原型）
  {
    const raw = gen10()
    raw.partDefinitions[0].parameters = JSON.parse('{"outer":[[0,0],[10,0],[10,10]],"mountingHoles":[],"finish":"ok","__proto__":{"polluted":true}}')
    const res = A.validateProjectAdapters(raw, { registry: reg })
    ok(res.ok === false, '自有 __proto__ 参数键 → 拒绝')
    eq(res.errorCount, 1, '自有 __proto__ → 恰 1 条')
    checkError(res.errors[0], { code: 'UNKNOWN_FIELD', path: `${P}/__proto__`, objectId: OBJECT_ID }, '自有 __proto__ 作为未知键定位')
    eq(({}).polluted, undefined, '校验未造成原型污染')
  }

  // ---- 校验器问题映射：前缀/默认 hint/自定义 hint/排序/去重/合法指针
  function customAdapterProject(type, validateParameters, extra = {}) {
    const customReg = newRegistryWith([demoDescriptor({ type, validateParameters, ...extra })])
    const raw = gen10()
    raw.partDefinitions[0].type = type
    return { customReg, raw }
  }
  {
    const { customReg, raw } = customAdapterProject('x-demo.issue1', () => [
      { code: 'UNKNOWN_FIELD', message: 'problem at root' },
    ])
    const res = A.validateProjectAdapters(raw, { registry: customReg })
    eq(res.errorCount, 1, '自定义问题：根问题恰 1 条')
    checkError(res.errors[0], { code: 'UNKNOWN_FIELD', path: P, objectId: OBJECT_ID }, '问题无 path → 映射到 …/parameters')
    eq(res.errors[0].message, '[UNKNOWN_FIELD] problem at root', 'message 无前缀则补 [code] ')
    ok(res.errors[0].hint.trim().length > 0, '问题无 hint → 取非空默认提示')
  }
  {
    const { customReg, raw } = customAdapterProject('x-demo.issue2', () => [
      { code: 'INVALID_FIELD_VALUE', path: '/outer/1', message: 'bad point', hint: 'fix outer' },
    ])
    const res = A.validateProjectAdapters(raw, { registry: customReg })
    checkError(res.errors[0], { code: 'INVALID_FIELD_VALUE', path: `${P}/outer/1`, objectId: OBJECT_ID }, '问题 path=/outer/1 → 追加到 …/parameters')
    eq(res.errors[0].message, '[INVALID_FIELD_VALUE] bad point', 'message 前缀补齐')
    eq(res.errors[0].hint, 'fix outer', '问题 hint 原样透传')
  }
  {
    const { customReg, raw } = customAdapterProject('x-demo.issue3', () => [
      { code: 'DRAWING_DATA_INCOMPLETE', message: '[DRAWING_DATA_INCOMPLETE] already prefixed' },
    ])
    const res = A.validateProjectAdapters(raw, { registry: customReg })
    eq(res.errors[0].message, '[DRAWING_DATA_INCOMPLETE] already prefixed', 'message 已带同码前缀不重复添加')
  }
  {
    const { customReg, raw } = customAdapterProject('x-demo.issue4', () => [
      { code: 'INVALID_FIELD_TYPE', path: '', message: 'x', hint: '' },
      { code: 'UNKNOWN_FIELD', path: '/b', message: 'b', hint: 5 },
      { code: 'INVALID_FIELD_TYPE', path: '/a', message: 'a', hint: '   ' },
    ])
    const res = A.validateProjectAdapters(raw, { registry: customReg })
    eq(res.errorCount, 3, '三个合法问题全部保留（hint 空/非字符串/空白不算畸形）')
    checkError(res.errors[0], { code: 'INVALID_FIELD_TYPE', path: P, objectId: OBJECT_ID }, '空 hint → 默认提示（path=""）')
    checkError(res.errors[1], { code: 'INVALID_FIELD_TYPE', path: `${P}/a`, objectId: OBJECT_ID }, '空白 hint → 默认提示（排序后 /a 在 /b 前）')
    checkError(res.errors[2], { code: 'UNKNOWN_FIELD', path: `${P}/b`, objectId: OBJECT_ID }, '非字符串 hint → 默认提示')
    ok(res.errors.every((item) => typeof item.hint === 'string' && item.hint.trim().length > 0), '所有问题 hint 非空')
  }
  {
    const { customReg, raw } = customAdapterProject('x-demo.issue5', () => [
      { code: 'UNKNOWN_FIELD', path: '/z', message: 'z' },
      { code: 'UNKNOWN_FIELD', path: '/a', message: 'a' },
      { code: 'UNKNOWN_FIELD', path: '/m', message: 'm' },
      { code: 'UNKNOWN_FIELD', path: '/a', message: 'a' },
    ])
    const res = A.validateProjectAdapters(raw, { registry: customReg })
    eq(res.errorCount, 3, '重复问题去重后 errorCount=3')
    deepEq(res.errors.map((item) => item.path), [`${P}/a`, `${P}/m`, `${P}/z`], '问题按 sortErrors 指针顺序排序')
    ok(res.errors.every((item) => item.code === 'UNKNOWN_FIELD' && item.objectId === OBJECT_ID), '去重/排序后归属不变')
  }
  {
    const { customReg, raw } = customAdapterProject('x-demo.issue6', () => [
      { code: 'UNKNOWN_FIELD', path: '/a~1b/c~0d', message: 'escaped' },
      { code: 'UNKNOWN_FIELD', path: '/', message: 'empty-key' },
    ])
    const res = A.validateProjectAdapters(raw, { registry: customReg })
    eq(res.errorCount, 2, '合法转义指针与空键指针问题被接受')
    ok(res.errors.some((item) => item.path === `${P}/a~1b/c~0d`), '合法 ~0/~1 转义指针原样追加')
    ok(res.errors.some((item) => item.path === `${P}/`), '"/"（空键段）指针合法并原样追加')
  }

  // ---- 校验器失败关闭：抛异常 / 非数组 / 项畸形 → 恰 1 条 INVALID_FIELD_VALUE @ …/parameters
  const malformedValidators = [
    ['抛出 Error', () => { throw new Error('SECRET-VALIDATOR-TEXT') }],
    ['返回 undefined', () => undefined],
    ['返回 null', () => null],
    ['返回对象', () => ({})],
    ['返回字符串', () => 'x'],
    ['返回 Promise', async () => []],
    ['数组项 null', () => [null]],
    ['数组项字符串', () => ['x']],
    ['数组项空对象', () => [{}]],
    ['未知 code', () => [{ code: 'BOGUS', message: 'x' }]],
    ['code 非字符串', () => [{ code: 7, message: 'x' }]],
    ['缺 message', () => [{ code: 'UNKNOWN_FIELD' }]],
    ['message 空串', () => [{ code: 'UNKNOWN_FIELD', message: '' }]],
    ['message 纯空白', () => [{ code: 'UNKNOWN_FIELD', message: '   ' }]],
    ['message 非字符串', () => [{ code: 'UNKNOWN_FIELD', message: 5 }]],
    ['path 无前导斜杠', () => [{ code: 'UNKNOWN_FIELD', message: 'x', path: 'no-slash' }]],
    ['path 含 ..', () => [{ code: 'UNKNOWN_FIELD', message: 'x', path: '/..' }]],
    ['path 含 a/../b', () => [{ code: 'UNKNOWN_FIELD', message: 'x', path: '/a/../b' }]],
    ['path 含非法转义 ~2', () => [{ code: 'UNKNOWN_FIELD', message: 'x', path: '/a~2b' }]],
    ['path 尾随 ~', () => [{ code: 'UNKNOWN_FIELD', message: 'x', path: '/a~' }]],
    ['path 非字符串 number', () => [{ code: 'UNKNOWN_FIELD', message: 'x', path: 123 }]],
    ['path null', () => [{ code: 'UNKNOWN_FIELD', message: 'x', path: null }]],
    ['path 布尔', () => [{ code: 'UNKNOWN_FIELD', message: 'x', path: true }]],
    ['多项中第二项畸形', () => [{ code: 'UNKNOWN_FIELD', message: 'x' }, null]],
    ['问题 code getter 抛错', () => [{ get code() { throw new Error('SECRET-GET') }, message: 'x' }]],
    ['问题数组 getter 抛错', () => { const a = []; Object.defineProperty(a, 0, { get() { throw new Error('SECRET-GET2') }, enumerable: true }); a.length = 1; return a }],
  ]
  for (let i = 0; i < malformedValidators.length; i += 1) {
    const [label, validateParameters] = malformedValidators[i]
    const type = `x-demo.badv${i}`
    const { customReg, raw } = customAdapterProject(type, validateParameters)
    let res
    let threw = false
    try {
      res = A.validateProjectAdapters(raw, { registry: customReg })
    } catch (error) {
      threw = true
    }
    ok(!threw, `校验器失败（${label}）：不抛普通异常`)
    ok(res.ok === false, `校验器失败（${label}）：ok:false`)
    eq(res.errorCount, 1, `校验器失败（${label}）：恰 1 条错误`)
    eq(res.errors.length, 1, `校验器失败（${label}）：errors.length=1`)
    checkError(res.errors[0], { code: 'INVALID_FIELD_VALUE', path: P, objectId: OBJECT_ID }, `校验器失败（${label}）`)
    ok(res.errors[0].message.includes('validateParameters'), `校验器失败（${label}）：消息说明 validateParameters 失败`)
    ok(!res.errors[0].message.includes('SECRET'), `校验器失败（${label}）：不泄露原始异常文本/堆栈`)
    ok(res.errors[0].hint.includes('validateParameters') && res.errors[0].hint.trim().length > 0, `校验器失败（${label}）：hint 指引校验器合同`)
  }

  // ---- 校验器收到的参数/上下文是冻结的深拷贝；校验后入参/哈希不变
  {
    let observed = null
    let calls = 0
    const spy = (parameters, context) => {
      calls += 1
      let mutationCaught = false
      try { parameters.finish = 'hacked' } catch { mutationCaught = true }
      let deepCaught = false
      try { parameters.outer[0][0] = 999 } catch { deepCaught = true }
      let contextCaught = false
      try { context.type = 'hacked' } catch { contextCaught = true }
      observed = {
        parametersFrozen: Object.isFrozen(parameters),
        partFrozen: Object.isFrozen(context.part),
        contextFrozen: Object.isFrozen(context),
        sameAsPartParameters: parameters === context.part.parameters,
        type: context.type,
        parameterVersion: context.parameterVersion,
        contextKeys: Object.keys(context).sort(),
        parameterKeys: Object.keys(parameters).sort(),
        mutationCaught,
        deepCaught,
        contextCaught,
        parametersRef: parameters,
      }
      return []
    }
    const { customReg, raw } = customAdapterProject('x-demo.spy', spy)
    const before = cloneValue(raw)
    const hashBefore = projectHash(raw)
    const res = A.validateProjectAdapters(raw, { registry: customReg })
    eq(res.ok, true, 'spy 校验器返回 [] → 校验通过')
    eq(calls, 1, 'validateProjectAdapters 对 1 个零件调用 validateParameters 恰 1 次')
    ok(observed.parametersFrozen && observed.partFrozen && observed.contextFrozen, '校验器收到冻结的 parameters/part/context')
    ok(observed.sameAsPartParameters, 'parameters === context.part.parameters（同一次深拷贝）')
    ok(observed.parametersRef !== raw.partDefinitions[0].parameters, 'parameters 是深拷贝（不是调用方对象引用）')
    eq(observed.type, 'x-demo.spy', 'context.type 正确')
    eq(observed.parameterVersion, '1.0', 'context.parameterVersion 正确')
    deepEq(observed.contextKeys, ['parameterVersion', 'part', 'type'], 'context 键恰为 part/type/parameterVersion')
    deepEq(observed.parameterKeys, ['finish', 'mountingHoles', 'outer'], 'parameters 是规范化参数的深拷贝')
    ok(observed.mutationCaught && observed.deepCaught && observed.contextCaught, '校验器尝试改入参/上下文会抛错（冻结）')
    deepEq(raw, before, 'validateProjectAdapters 不修改调用方项目')
    eq(projectHash(raw), hashBefore, 'validateProjectAdapters 不改变 projectHash')
    eq(res.projectHash, hashBefore, '返回 projectHash 等于输入哈希')
  }
})


// =========================================================================== 07 视图能力拒绝（N-ADPT-02 / 多实例并集 / 路径 / 空注册表裁定）
await group('07 视图能力拒绝：N-ADPT-02 路径、每视图 1 条、多实例并集、规范化下标', () => {
  const reg = demoRegistry()
  const allViews = ['front', 'top', 'end', 'section', 'detail']
  const allSections = ['full', 'half', 'local', 'oblique', 'removed']
  const allSurfaces = ['outer', 'materialFaces', 'hidden']

  // ---- N-ADPT-02 夹具：注册 demo 后请求全剖 → 1 条 @ /views/1/section
  const fixture = cloneValue(NEG05_FIXTURES['adapter-capability-unsupported.json'])
  deepEq(normalizeProject(fixture).views.map((view) => view.id), ['view:e1-front', 'view:e1-section-test'], 'N-ADPT-02 规范化 views 下标：section 在 /views/1')
  const base = validateViewCombinations(fixture, { registeredAdapters: A.listAdapters(reg) })
  ok(base.ok === true, 'N-ADPT-02 数据层/视图组合（已注册 x-demo.widget）通过 → 能力拒绝来自协议层')
  const result = A.validateProjectAdapters(fixture, { registry: reg })
  ok(result.ok === false, 'N-ADPT-02 协议校验拒绝')
  eq(result.errorCount, 1, 'N-ADPT-02 errorCount=1')
  eq(result.errors.length, 1, 'N-ADPT-02 恰 1 条错误')
  const error = result.errors[0]
  checkError(error, { code: 'PART_CAPABILITY_UNSUPPORTED', path: '/views/1/section', objectId: 'view:e1-section-test' }, 'N-ADPT-02 错误')
  ok(error.message.includes('view:section'), 'N-ADPT-02 message 列出 view:section')
  ok(error.message.includes('section:full'), 'N-ADPT-02 message 列出 section:full')
  ok(error.message.includes('x-demo.widget'), 'N-ADPT-02 message 列出涉及的适配器类型 x-demo.widget')
  ok(error.hint.includes('supportsViews') && error.hint.includes('supportsSections') && error.hint.includes('materialSurfaces'), '能力错误 hint 指引补齐三项声明')
  ok(error.hint.includes('不得降级'), '能力错误 hint 明确不得降级/占位')
  checkHasNoIrOrCounts(result, 'N-ADPT-02 validate')
  ok(result.projectHash === base.projectHash && result.projectId === base.projectId, 'N-ADPT-02 失败保留 projectHash/projectId')
  const buildRes = A.buildAdapterIR(fixture, { registry: reg })
  deepEq(buildRes, result, 'N-ADPT-02 buildAdapterIR 返回与 validateProjectAdapters 相同的失败结果')
  checkHasNoIrOrCounts(buildRes, 'N-ADPT-02 build')
  ok(A.validateProjectAdapters(fixture, { registry: builtinRegistry() }).ok === false, 'N-ADPT-02 未注册 demo 的默认内建注册表也失败')
  checkError(A.validateProjectAdapters(fixture, { registry: builtinRegistry() }).errors[0], {
    code: 'UNKNOWN_PART_TYPE', path: '/partDefinitions/0/type', objectId: 'part:demo-widget',
  }, 'N-ADPT-02 未注册 demo → 数据层 UNKNOWN_PART_TYPE 优先')

  // ---- 同一视图多实例仅 1 条
  {
    const raw = cloneValue(fixture)
    raw.instances.push(makeInstance('inst:demo-widget-02', 'part:demo-widget'))
    raw.views.find((view) => view.id === 'view:e1-section-test').instanceRefs.push('inst:demo-widget-02')
    const res = A.validateProjectAdapters(raw, { registry: reg })
    eq(res.errorCount, 1, '同一 section 视图 2 个 demo 实例仍恰 1 条')
    eq(res.errors.length, 1, '多实例不重复报')
    eq(res.errors[0].path, '/views/1/section', '多实例错误仍定位 /views/1/section')
    eq(res.errors[0].objectId, 'view:e1-section-test', '多实例错误 objectId 仍是 view.id')
  }

  // ---- 混合实例：已注册 demo 缺 view:top，内建 customProfile 支持 top → 只列 demo 类型
  {
    const raw = projectShell({
      parts: [demoPart(), customProfilePart()],
      instances: [makeInstance('inst:demo-widget-01', 'part:demo-widget'), makeInstance('inst:plate-01', 'part:plate')],
      views: [
        makeView('view:a-front', 'front', ['inst:demo-widget-01', 'inst:plate-01']),
        makeView('view:b-top', 'top', ['inst:demo-widget-01', 'inst:plate-01']),
      ],
    })
    const res = A.validateProjectAdapters(raw, { registry: reg })
    eq(res.errorCount, 1, 'front+top（混合实例）仅 top 视图 1 条错误')
    checkError(res.errors[0], { code: 'PART_CAPABILITY_UNSUPPORTED', path: '/views/1', objectId: 'view:b-top' }, 'top 视图能力错误')
    ok(res.errors[0].message.includes('view:top'), 'top 视图错误列出 view:top')
    ok(res.errors[0].message.includes('x-demo.widget'), 'top 视图错误列出 x-demo.widget')
    ok(!res.errors[0].message.includes('customProfile'), '只列缺能力的适配器类型（内建 customProfile 不列入）')
    ok(!res.errors[0].message.includes('visible:'), 'front 已通过的可见面词不误报为缺失')
  }

  // ---- 两个适配器各缺不同词：并集按 required 顺序；类型按首次出现顺序
  {
    const defA = demoDescriptor({ type: 'x-demo.a', supportsViews: allViews, supportsSections: allSections, materialSurfaces: ['outer', 'materialFaces'] })
    const defB = demoDescriptor({ type: 'x-demo.b', supportsViews: allViews, supportsSections: allSections, materialSurfaces: ['outer', 'hidden'] })
    const regAB = newRegistryWith([defA, defB])
    const mk = (refs) => projectShell({
      parts: [basePart('part:a', 'x-demo.a', validDemoParams()), basePart('part:b', 'x-demo.b', validDemoParams())],
      instances: [makeInstance('inst:alpha-01', 'part:a'), makeInstance('inst:beta-01', 'part:b')],
      views: [makeView('view:a-front', 'front', refs)],
    })
    const res = A.validateProjectAdapters(mk(['inst:alpha-01', 'inst:beta-01']), { registry: regAB })
    eq(res.errorCount, 1, '两适配器各缺不同词 → 同视图合并为 1 条')
    checkError(res.errors[0], { code: 'PART_CAPABILITY_UNSUPPORTED', path: '/views/0', objectId: 'view:a-front' }, '两适配器并集错误')
    const text = res.errors[0].message
    ok(text.includes('visible:materialFaces') && text.includes('visible:hidden'), '并集同时列出 visible:materialFaces 与 visible:hidden')
    ok(text.indexOf('visible:materialFaces') < text.indexOf('visible:hidden'), '并集按 required 顺序（materialFaces 在 hidden 前）')
    ok(text.indexOf('x-demo.a') < text.indexOf('x-demo.b'), '涉及类型按首次出现顺序')
    const swapped = A.validateProjectAdapters(mk(['inst:beta-01', 'inst:alpha-01']), { registry: regAB })
    eq(swapped.errorCount, 1, '实例顺序交换后仍 1 条')
    ok(swapped.errors[0].message.indexOf('x-demo.b') < swapped.errors[0].message.indexOf('x-demo.a'), '实例顺序交换 → 涉及类型按新的首次出现顺序')
    ok(swapped.errors[0].message.indexOf('visible:materialFaces') < swapped.errors[0].message.indexOf('visible:hidden'), '实例顺序交换不影响 missing 的 required 顺序')
  }

  // ---- 缺 visible:* 的自建反例
  for (const [label, surfaces, missingToken] of [
    ['缺 hidden', ['outer', 'materialFaces'], 'visible:hidden'],
    ['缺 materialFaces', ['outer', 'hidden'], 'visible:materialFaces'],
  ]) {
    const type = label === '缺 hidden' ? 'x-demo.nohidden' : 'x-demo.nofaces'
    const custom = newRegistryWith([demoDescriptor({ type, supportsViews: allViews, supportsSections: allSections, materialSurfaces: surfaces })])
    const raw = gen10()
    raw.partDefinitions[0].type = type
    const res = A.validateProjectAdapters(raw, { registry: custom })
    eq(res.errorCount, 1, `${label}：front 视图 1 条能力错误`)
    checkError(res.errors[0], { code: 'PART_CAPABILITY_UNSUPPORTED', path: '/views/0', objectId: 'view:e1-front' }, `${label} 错误`)
    ok(res.errors[0].message.includes(missingToken), `${label}：message 列出 ${missingToken}`)
    ok(res.errors[0].message.includes(type), `${label}：message 列出适配器类型`)
    ok(!res.errors[0].message.includes('view:front'), `${label}：已支持的 view:front 不列入缺失`)
  }

  // ---- 缺 section:half / section:local：逐视图定位（只声明 full）
  {
    const onlyFullReg = newRegistryWith([demoDescriptor({
      type: 'x-demo.onlyfull', supportsViews: allViews, supportsSections: ['full'], materialSurfaces: allSurfaces,
    })])
    const raw = projectShell({
      parts: [basePart('part:widget', 'x-demo.onlyfull', validDemoParams())],
      instances: [makeInstance('inst:widget-01', 'part:widget')],
      views: [
        makeView('view:a-front', 'front', ['inst:widget-01']),
        makeSectionView('view:b-sec-full', ['inst:widget-01'], 'full'),
        makeSectionView('view:c-sec-half', ['inst:widget-01'], 'half'),
        makeSectionView('view:d-sec-local', ['inst:widget-01'], 'local'),
      ],
    })
    const res = A.validateProjectAdapters(raw, { registry: onlyFullReg })
    ok(res.ok === false && res.errorCount === 2, '只声明 full：half/local 两视图各 1 条 → errorCount=2')
    checkError(res.errors[0], { code: 'PART_CAPABILITY_UNSUPPORTED', path: '/views/2/section', objectId: 'view:c-sec-half' }, '缺 section:half 定位 /views/2/section')
    checkError(res.errors[1], { code: 'PART_CAPABILITY_UNSUPPORTED', path: '/views/3/section', objectId: 'view:d-sec-local' }, '缺 section:local 定位 /views/3/section')
    ok(res.errors[0].message.includes('section:half') && !res.errors[0].message.includes('section:local'), 'half 视图只列 section:half')
    ok(res.errors[1].message.includes('section:local'), 'local 视图列出 section:local')
    ok(res.errors.every((item) => !item.message.includes('view:section')), '已支持的 view:section 不列入缺失')
  }

  // ---- 缺 detail 能力（view:detail + detail:enlarge）：path=/views/<i>/detail
  {
    const noDetailReg = newRegistryWith([demoDescriptor({
      type: 'x-demo.nodetail', supportsViews: ['front', 'top', 'end', 'section'], supportsSections: allSections, materialSurfaces: allSurfaces,
    })])
    const raw = projectShell({
      parts: [basePart('part:widget', 'x-demo.nodetail', validDemoParams())],
      instances: [makeInstance('inst:widget-01', 'part:widget')],
      views: [
        makeView('view:a-front', 'front', ['inst:widget-01']),
        makeDetailView('view:b-detail', ['inst:widget-01'], 'view:a-front'),
      ],
    })
    const res = A.validateProjectAdapters(raw, { registry: noDetailReg })
    eq(res.errorCount, 1, '缺 detail 能力：恰 1 条')
    checkError(res.errors[0], { code: 'PART_CAPABILITY_UNSUPPORTED', path: '/views/1/detail', objectId: 'view:b-detail' }, '缺 detail 能力定位 /views/1/detail')
    ok(res.errors[0].message.includes('view:detail') && res.errors[0].message.includes('detail:enlarge'), 'detail 缺失词含 view:detail 与 detail:enlarge')
    ok(res.errors[0].message.includes('x-demo.nodetail'), 'detail 错误列出适配器类型')
  }

  // ---- detail 能力满足（内建）+ 全部 5 类剖切满足（内建）
  {
    const okDetail = projectShell({
      parts: [customProfilePart()],
      instances: [makeInstance('inst:plate-01', 'part:plate')],
      views: [
        makeView('view:a-front', 'front', ['inst:plate-01']),
        makeDetailView('view:b-detail', ['inst:plate-01'], 'view:a-front'),
      ],
    })
    eq(A.validateProjectAdapters(okDetail, { registry: builtinRegistry() }).ok, true, '内建适配器支持 detail 视图（能力校验通过）')
    const sections = projectShell({
      parts: [customProfilePart()],
      instances: [makeInstance('inst:plate-01', 'part:plate')],
      views: [
        makeView('view:a-front', 'front', ['inst:plate-01']),
        ...allSections.map((kind, index) => makeSectionView(`view:s${index}-${kind}`, ['inst:plate-01'], kind)),
      ],
    })
    eq(A.validateProjectAdapters(sections, { registry: builtinRegistry() }).ok, true, '内建适配器支持全部 5 类剖切视图（能力校验通过）')
  }

  // ---- top/end 的 path=/views/<i>；规范化下标（输入倒序仍按 id 排序定位）
  {
    const mk = (kind) => {
      const raw = gen10()
      raw.views = [makeView(`view:e1-${kind}`, kind, ['inst:demo-widget-01'])]
      return raw
    }
    for (const kind of ['top', 'end']) {
      const res = A.validateProjectAdapters(mk(kind), { registry: reg })
      eq(res.errorCount, 1, `demo 对 ${kind} → 1 条错误`)
      checkError(res.errors[0], { code: 'PART_CAPABILITY_UNSUPPORTED', path: '/views/0', objectId: `view:e1-${kind}` }, `${kind} 错误路径 /views/0`)
      ok(res.errors[0].message.includes(`view:${kind}`), `${kind} 错误 message 列出 view:${kind}`)
    }
    const raw = gen10()
    raw.views = [
      makeSectionView('view:z-section', ['inst:demo-widget-01'], 'full'),
      makeView('view:a-front', 'front', ['inst:demo-widget-01']),
    ]
    const res = A.validateProjectAdapters(raw, { registry: reg })
    eq(res.errorCount, 1, '输入倒序两视图（a-front/z-section）→ 1 条错误')
    checkError(res.errors[0], { code: 'PART_CAPABILITY_UNSUPPORTED', path: '/views/1/section', objectId: 'view:z-section' }, '规范化后 z-section 在 /views/1/section')
  }

  // ---- 同一项目同时有参数错误与能力错误（两类校验独立收集）
  {
    const raw = gen10()
    raw.partDefinitions[0].parameters.outer = []
    raw.views.push(makeView('view:e1-top', 'top', ['inst:demo-widget-01'], { origin: [10, 10] }))
    const res = A.validateProjectAdapters(raw, { registry: reg })
    eq(res.errorCount, 2, '参数错误 + 能力错误共 2 条')
    checkError(res.errors[0], { code: 'INVALID_FIELD_VALUE', path: '/partDefinitions/0/parameters/outer', objectId: 'part:demo-widget' }, '同项目参数错误保留')
    checkError(res.errors[1], { code: 'PART_CAPABILITY_UNSUPPORTED', path: '/views/1', objectId: 'view:e1-top' }, '同项目能力错误保留')
  }

  // ---- 校验通过/失败都不调用 buildContribution；buildAdapterIR 在能力失败时 0 次调用
  {
    const demoBase = createDemoWidgetAdapter()
    let builderCalls = 0
    const counting = demoDescriptor({
      type: 'x-demo.widget',
      buildContribution: (input) => {
        builderCalls += 1
        return demoBase.buildContribution(input)
      },
    })
    const countReg = newRegistryWith([counting])
    const okRaw = gen10()
    eq(A.validateProjectAdapters(okRaw, { registry: countReg }).ok, true, '计数适配器：front 项目校验通过')
    eq(builderCalls, 0, 'validateProjectAdapters 通过时不调用 buildContribution')
    const failedRaw = cloneValue(fixture)
    eq(A.validateProjectAdapters(failedRaw, { registry: countReg }).errorCount, 1, '计数适配器：N-ADPT-02 校验失败')
    eq(builderCalls, 0, 'validateProjectAdapters 失败时也不调用 buildContribution')
    ok(A.buildAdapterIR(failedRaw, { registry: countReg }).ok === false, '计数适配器：N-ADPT-02 buildAdapterIR 失败')
    eq(builderCalls, 0, '能力校验失败 → buildAdapterIR 不调用任何 buildContribution')
  }

  // ---- 数据层/视图组合失败：原样透传、不追加适配器错误（含不调用校验器/构建器）
  {
    let validatorCalls = 0
    let builderCalls = 0
    const demoBase = createDemoWidgetAdapter()
    const counting = demoDescriptor({
      type: 'x-demo.widget',
      validateParameters: (parameters, context) => { validatorCalls += 1; return demoBase.validateParameters(parameters, context) },
      buildContribution: (input) => { builderCalls += 1; return demoBase.buildContribution(input) },
    })
    const countReg = newRegistryWith([counting])
    const raw = cloneValue(fixture)
    raw.views[1].section = { kind: 'half', cutLine: { from: [0, 0], to: [60, 25] }, viewDirection: [0, 1] } // half 缺 halfSide → 数据层失败
    const baseBreak = validateViewCombinations(raw, { registeredAdapters: A.listAdapters(countReg) })
    ok(baseBreak.ok === false, '数据层失败样例：half 缺 halfSide')
    const res = A.validateProjectAdapters(raw, { registry: countReg })
    deepEq(res, baseBreak, '数据层失败 → validateProjectAdapters 原样透传（不追加/不改写）')
    eq(res.errorCount, baseBreak.errors.length, '数据层失败 errorCount 保持')
    ok(res.errors.every((item) => item.code !== 'PART_CAPABILITY_UNSUPPORTED'), '数据层失败不追加 PART_CAPABILITY_UNSUPPORTED')
    ok(res.errors.every((item) => item.code !== 'UNKNOWN_PART_TYPE'), '数据层失败不追加 UNKNOWN_PART_TYPE')
    eq(validatorCalls, 0, '基础失败早返回 → 不调用 validateParameters')
    eq(builderCalls, 0, '基础失败早返回 → 不调用 buildContribution')
    deepEq(A.buildAdapterIR(raw, { registry: countReg }), baseBreak, '基础失败 buildAdapterIR 也原样透传')
    eq(builderCalls, 0, '基础失败 buildAdapterIR 不调用 buildContribution')
  }

  // ---- lead 裁定 (b)：空/非法 registry 下内建项目只报 UNKNOWN_PART_TYPE，不追加能力错误
  {
    const minimal = load04('minimal-valid.json')
    for (const options of [undefined, null, {}, { registry: null }, { registry: {} }, { registry: 123 }, { registry: 'x' }]) {
      const res = A.validateProjectAdapters(minimal, options)
      ok(res.ok === false, '空/非法 registry：内建项目失败关闭')
      eq(res.errorCount, 1, '空/非法 registry：内建项目仅 1 条错误')
      eq(res.errors.length, 1, '空/非法 registry：errors 仅 1 条')
      checkError(res.errors[0], { code: 'UNKNOWN_PART_TYPE', path: '/partDefinitions/0/type', objectId: 'part:base-plate' }, '空/非法 registry：UNKNOWN_PART_TYPE @ /partDefinitions/0/type')
      ok(res.errors.every((item) => item.code !== 'PART_CAPABILITY_UNSUPPORTED'), '空/非法 registry：不追加 PART_CAPABILITY_UNSUPPORTED')
      checkHasNoIrOrCounts(res, '空/非法 registry validate')
    }
    const externalRes = A.validateProjectAdapters(gen10())
    const baseExternal = validateViewCombinations(gen10(), { registeredAdapters: [] })
    deepEq(externalRes, baseExternal, '空注册表外部项目：数据层 UNKNOWN_PART_TYPE 原样透传')
    eq(externalRes.errorCount, 1, '空注册表外部项目 errorCount=1')
    checkError(externalRes.errors[0], { code: 'UNKNOWN_PART_TYPE', path: '/partDefinitions/0/type', objectId: 'part:demo-widget' }, '空注册表外部项目：数据层 UNKNOWN_PART_TYPE')
  }
})


// =========================================================================== 08 invokeAdapter 与二维贡献校验
await group('08 invokeAdapter：demo/内建贡献、非法定义、异常/畸形返回值、-0/别名/输入冻结', () => {
  const reg = builtinRegistry()
  const demo = createDemoWidgetAdapter()
  const front = makeView('view:a-front', 'front', ['inst:a'])
  const baseInput = () => ({
    part: demoPart(),
    instance: makeInstance('inst:demo-widget-01', 'part:demo-widget'),
    view: front,
    requiredCapabilities: ['view:front', 'visible:outer', 'visible:materialFaces', 'visible:hidden'],
  })

  // ---- demo 合法调用
  {
    const input = baseInput()
    const before = cloneValue(input)
    const res = A.invokeAdapter(demo, input)
    ok(res.ok === true, 'demo invoke 成功')
    deepEq(Object.keys(res).sort(), ['contribution', 'ok'], 'invoke 成功返回恰 {ok,contribution}')
    deepEq(res.contribution, {
      geometries: [{ kind: 'polyline', points: [[0, 0], [60, 0], [60, 25], [0, 25]], closed: true }],
    }, 'demo 贡献 = outer 闭合 polyline（不猜孔半径/孔圆）')
    ok(res.contribution.geometries[0].points !== input.part.parameters.outer, '贡献 points 是新数组（非入参引用）')
    ok(res.contribution.geometries[0].points[0] !== input.part.parameters.outer[0], '贡献点也是新对象')
    deepEq(input, before, 'invokeAdapter 不修改调用方 input')
    ok(!Object.isFrozen(input) && !Object.isFrozen(input.part), 'invokeAdapter 不冻结调用方 input')
    // finish/mountingHoles 不影响几何
    const changed = baseInput()
    changed.part.parameters.finish = 'painted'
    changed.part.parameters.mountingHoles = [[1, 1]]
    const res2 = A.invokeAdapter(demo, changed)
    deepEq(res2.contribution, res.contribution, 'finish/mountingHoles 改变不改变 demo 几何（不生成孔圆）')
  }

  // ---- 内建贡献：shaft / gearBlank / customProfile / standardPart
  {
    const shaft = A.getAdapter(reg, 'shaft')
    const res = A.invokeAdapter(shaft, { part: shaftPart(), instance: makeInstance('inst:s', 'part:shaft'), view: front, requiredCapabilities: [] })
    ok(res.ok === true, 'shaft invoke 成功')
    deepEq(res.contribution, {
      geometries: [
        { kind: 'polyline', points: [[0, -10], [30, -10], [30, 10], [0, 10]], closed: true },
        { kind: 'polyline', points: [[30, -7.5], [55, -7.5], [55, 7.5], [30, 7.5]], closed: true },
      ],
    }, 'shaft 每段闭合矩形 polyline，x0 从 0 累加、r=diameterMm/2')
    const three = shaftPart('part:shaft3', [
      { diameterMm: 10, lengthMm: 5 }, { diameterMm: 20, lengthMm: 7 }, { diameterMm: 6, lengthMm: 3 },
    ])
    const res3 = A.invokeAdapter(shaft, { part: three, view: front })
    eq(res3.contribution.geometries.length, 3, 'shaft 三段 → 3 个贡献图元')
    deepEq(res3.contribution.geometries[2].points, [[12, -3], [15, -3], [15, 3], [12, 3]], 'shaft 第三段 x0=12、x1=15')
    ok(res3.contribution.geometries.every((g) => g.closed === true && g.points.every((p) => !Object.is(p[0], -0) && !Object.is(p[1], -0))), 'shaft 贡献全部 closed:true 且无 -0')

    const gear = A.getAdapter(reg, 'gearBlank')
    const gearRes = A.invokeAdapter(gear, { part: gearBlankPart(), view: front })
    ok(gearRes.ok === true, 'gearBlank invoke 成功')
    deepEq(gearRes.contribution, { geometries: [{ kind: 'circle', center: [0, 0], radius: 38.75 }] }, 'gearBlank 分度圆 radius=moduleMm*teeth/2=38.75')

    const custom = A.getAdapter(reg, 'customProfile')
    const profile = customProfilePart('part:flange', {
      outer: [[0, 0], [40, 0], [40, 30], [0, 30]],
      holes: [[[5, 5], [10, 5], [10, 10], [5, 10]], [[20, 10], [30, 10], [30, 20], [20, 20]]],
    })
    const customRes = A.invokeAdapter(custom, { part: profile, view: front })
    ok(customRes.ok === true, 'customProfile invoke 成功')
    eq(customRes.contribution.geometries.length, 3, 'customProfile outer + 2 holes → 3 个 polyline')
    deepEq(customRes.contribution.geometries[0].points, profile.parameters.outer, 'customProfile 首个 polyline 是 outer')
    deepEq(customRes.contribution.geometries[1].points, profile.parameters.holes[0], 'customProfile 第二图元是 holes[0]')
    deepEq(customRes.contribution.geometries[2].points, profile.parameters.holes[1], 'customProfile 第三图元是 holes[1]（声明顺序）')
    ok(customRes.contribution.geometries.every((g) => g.kind === 'polyline' && g.closed === true), 'customProfile 全部闭合 polyline')
    const single = customProfilePart('part:plate2', { outer: [[0, 0], [10, 0], [10, 10]], holes: [] })
    const singleRes = A.invokeAdapter(custom, { part: single, view: front })
    eq(singleRes.contribution.geometries.length, 1, 'customProfile holes:[] → 仅 outer 1 个 polyline')

    const standard = A.getAdapter(reg, 'standardPart')
    const standardRes = A.invokeAdapter(standard, { part: standardPart(), view: front })
    ok(standardRes.ok === true, 'standardPart invoke 成功')
    deepEq(standardRes.contribution, { geometries: [] }, 'standardPart 贡献空 geometries（不造占位）')

    // 内建直接调用缺参数 → 抛出被映射为 INVALID_FIELD_VALUE
    const badShaft = A.invokeAdapter(shaft, { part: { type: 'shaft', parameters: {} }, view: front })
    ok(badShaft.ok === false && badShaft.errors[0].code === 'INVALID_FIELD_VALUE' && badShaft.errors[0].path === '', 'shaft 缺 segments 的畸形直接调用 → INVALID_FIELD_VALUE @ ""')
  }

  // ---- 非法 definition：不抛、恰 1 条 INVALID_FIELD_VALUE @ '' 无 objectId
  for (const badDef of [null, undefined, {}, { type: 'x-demo.a' }, { buildContribution: 1 }, 'x', 42]) {
    const res = A.invokeAdapter(badDef, baseInput())
    ok(res !== null && typeof res === 'object' && res.ok === false, '非法 definition → invoke 失败')
    eq(res.errorCount, 1, '非法 definition errorCount=1')
    eq(res.errors.length, 1, '非法 definition 恰 1 条')
    checkError(res.errors[0], { code: 'INVALID_FIELD_VALUE', path: '' }, '非法 definition invoke 错误')
  }

  // ---- 适配器抛异常 / 返回非对象
  {
    const throwing = { ...demo, buildContribution: () => { throw new Error('SECRET-BUILDER-TEXT') } }
    const res = A.invokeAdapter(throwing, baseInput())
    ok(res.ok === false && res.errorCount === 1 && res.errors.length === 1, 'builder 抛异常 → 失败恰 1 条')
    checkError(res.errors[0], { code: 'INVALID_FIELD_VALUE', path: '' }, 'builder 抛异常错误')
    ok(!res.errors[0].message.includes('SECRET-BUILDER-TEXT'), 'builder 抛异常：不泄露原始异常文本/堆栈')
    ok(res.errors[0].message.includes('buildContribution'), 'builder 抛异常：消息说明 buildContribution 失败')
    for (const raw of [undefined, null, [], 'x', 42, true, () => {}]) {
      const bad = A.invokeAdapter({ ...demo, buildContribution: () => raw }, baseInput())
      ok(bad.ok === false && bad.errorCount === 1 && bad.errors.length === 1, 'builder 返回非普通对象 → 失败恰 1 条')
      checkError(bad.errors[0], { code: 'INVALID_FIELD_VALUE', path: '' }, 'builder 返回非普通对象错误')
    }
  }

  // ---- 非法贡献形状矩阵（全部 → 恰 1 条 INVALID_FIELD_VALUE @ ''，无 objectId）
  const invalidContributions = [
    ['顶层 null', null], ['顶层数组', []], ['顶层字符串', 'x'], ['顶层数字', 42],
    ['缺 geometries', {}], ['geometries undefined', { geometries: undefined }], ['geometries null', { geometries: null }],
    ['geometries 对象', { geometries: {} }], ['geometries 字符串', { geometries: 'x' }], ['未知顶层键', { geometries: [], extra: 1 }],
    ['未知顶层键 undefined', { geometries: [], extra: undefined }], ['别的顶层键', { items: [] }],
    ['几何项 null', { geometries: [null] }], ['几何项数组', { geometries: [[]] }], ['几何项空对象', { geometries: [{}] }],
    ['未知 kind', { geometries: [{ kind: 'arc', center: [0, 0], radius: 1 }] }], ['kind 非字符串', { geometries: [{ kind: 1 }] }],
    ['polyline 缺 points', { geometries: [{ kind: 'polyline', closed: true }] }],
    ['polyline 缺 closed', { geometries: [{ kind: 'polyline', points: [[0, 0], [1, 0], [1, 1]] }] }],
    ['polyline closed 字符串', { geometries: [{ kind: 'polyline', points: [[0, 0], [1, 0], [1, 1]], closed: 'true' }] }],
    ['polyline closed 数字', { geometries: [{ kind: 'polyline', points: [[0, 0], [1, 0], [1, 1]], closed: 1 }] }],
    ['polyline closed:true 但仅 2 点', { geometries: [{ kind: 'polyline', points: [[0, 0], [1, 1]], closed: true }] }],
    ['polyline closed:true 但 1 点', { geometries: [{ kind: 'polyline', points: [[0, 0]], closed: true }] }],
    ['polyline points 字符串', { geometries: [{ kind: 'polyline', points: 'x', closed: false }] }],
    ['polyline points 对象', { geometries: [{ kind: 'polyline', points: {}, closed: false }] }],
    ['polyline 未知键 center', { geometries: [{ kind: 'polyline', points: [[0, 0], [1, 0]], closed: false, center: [0, 0] }] }],
    ['polyline 点非数组', { geometries: [{ kind: 'polyline', points: ['x', [1, 0]], closed: false }] }],
    ['polyline 点长度 1', { geometries: [{ kind: 'polyline', points: [[0], [1, 0]], closed: false }] }],
    ['polyline 点长度 3', { geometries: [{ kind: 'polyline', points: [[0, 0, 0], [1, 0]], closed: false }] }],
    ['polyline 点分量字符串', { geometries: [{ kind: 'polyline', points: [[0, 'x'], [1, 0]], closed: false }] }],
    ['polyline 点分量 NaN', { geometries: [{ kind: 'polyline', points: [[0, 0], [NaN, 0]], closed: false }] }],
    ['polyline 点分量 Infinity', { geometries: [{ kind: 'polyline', points: [[0, 0], [Infinity, 0]], closed: false }] }],
    ['polyline 点分量 -Infinity', { geometries: [{ kind: 'polyline', points: [[0, 0], [-Infinity, 0]], closed: false }] }],
    ['circle 缺 center', { geometries: [{ kind: 'circle', radius: 1 }] }],
    ['circle 缺 radius', { geometries: [{ kind: 'circle', center: [0, 0] }] }],
    ['circle 未知键 closed', { geometries: [{ kind: 'circle', center: [0, 0], radius: 1, closed: true }] }],
    ['circle center 长度 1', { geometries: [{ kind: 'circle', center: [0], radius: 1 }] }],
    ['circle center NaN', { geometries: [{ kind: 'circle', center: [0, NaN], radius: 1 }] }],
    ['circle center 分量字符串', { geometries: [{ kind: 'circle', center: [0, '0'], radius: 1 }] }],
    ['circle radius 0', { geometries: [{ kind: 'circle', center: [0, 0], radius: 0 }] }],
    ['circle radius 负', { geometries: [{ kind: 'circle', center: [0, 0], radius: -1 }] }],
    ['circle radius NaN', { geometries: [{ kind: 'circle', center: [0, 0], radius: NaN }] }],
    ['circle radius Infinity', { geometries: [{ kind: 'circle', center: [0, 0], radius: Infinity }] }],
    ['circle radius 字符串', { geometries: [{ kind: 'circle', center: [0, 0], radius: '3' }] }],
    ['circle radius -0', { geometries: [{ kind: 'circle', center: [0, 0], radius: -0 }] }],
    ['第二图元非法', { geometries: [{ kind: 'circle', center: [0, 0], radius: 1 }, { kind: 'line' }] }],
  ]
  let invalidIndex = 0
  for (const [label, raw] of invalidContributions) {
    invalidIndex += 1
    const definition = { ...demo, buildContribution: () => raw }
    let res
    let threw = false
    try { res = A.invokeAdapter(definition, baseInput()) } catch { threw = true }
    ok(!threw, `非法贡献（${label}）：不抛普通异常`)
    ok(res !== null && typeof res === 'object' && res.ok === false, `非法贡献（${label}）：ok:false`)
    eq(res.errorCount, 1, `非法贡献（${label}）：errorCount=1`)
    eq(res.errors.length, 1, `非法贡献（${label}）：恰 1 条`)
    checkError(res.errors[0], { code: 'INVALID_FIELD_VALUE', path: '' }, `非法贡献（${label}）`)
    deepEq(Object.keys(res).sort(), ['errorCount', 'errors', 'ok'], `非法贡献（${label}）：失败信封恰 {ok,errorCount,errors}`)
  }
  ok(invalidIndex === invalidContributions.length && invalidIndex >= 45, '非法贡献矩阵覆盖 ≥45 个形状')

  // ---- 合法贡献：空、开放折线、闭合折线、圆、-0 归一、null 原型对象
  {
    const valid = [
      ['空 geometries', { geometries: [] }],
      ['开放 polyline 2 点', { geometries: [{ kind: 'polyline', points: [[0, 0], [1, 0]], closed: false }] }],
      ['闭合 polyline 3 点', { geometries: [{ kind: 'polyline', points: [[0, 0], [1, 0], [1, 1]], closed: true }] }],
      ['circle', { geometries: [{ kind: 'circle', center: [2, 3], radius: 1.5 }] }],
      ['多图元保序', { geometries: [
        { kind: 'circle', center: [0, 0], radius: 1 },
        { kind: 'polyline', points: [[0, 0], [1, 1]], closed: false },
      ] }],
    ]
    for (const [label, raw] of valid) {
      const res = A.invokeAdapter({ ...demo, buildContribution: () => raw }, baseInput())
      ok(res.ok === true, `合法贡献（${label}）通过`)
      deepEq(res.contribution, raw, `合法贡献（${label}）形状保持`)
    }
    const negZero = A.invokeAdapter({
      ...demo,
      buildContribution: () => ({
        geometries: [
          { kind: 'polyline', points: [[-0, -0], [1, -0], [1, 1]], closed: true },
          { kind: 'circle', center: [-0, -0], radius: 2.5 },
        ],
      }),
    }, baseInput())
    ok(negZero.ok === true, '含 -0 的贡献合法（归一为 0）')
    ok(Object.is(negZero.contribution.geometries[0].points[0][0], 0) && Object.is(negZero.contribution.geometries[0].points[0][1], 0), 'polyline -0 → 0')
    ok(Object.is(negZero.contribution.geometries[0].points[1][1], 0), 'polyline 分量 -0 → 0')
    ok(Object.is(negZero.contribution.geometries[1].center[0], 0) && Object.is(negZero.contribution.geometries[1].center[1], 0), 'circle center -0 → 0')
    const nullProtoGeometry = Object.assign(Object.create(null), { kind: 'circle', center: [0, 0], radius: 1 })
    const nullProtoContribution = Object.assign(Object.create(null), { geometries: [nullProtoGeometry] })
    const npRes = A.invokeAdapter({ ...demo, buildContribution: () => nullProtoContribution }, baseInput())
    ok(npRes.ok === true, 'null 原型普通对象的合法贡献被接受')
    deepEq(npRes.contribution, { geometries: [{ kind: 'circle', center: [0, 0], radius: 1 }] }, 'null 原型贡献归一为普通对象')
  }

  // ---- 返回贡献不引用适配器原数组（改写原始返回值不影响结果）
  {
    const raw = { geometries: [{ kind: 'polyline', points: [[0, 0], [1, 0], [1, 1]], closed: true }] }
    const res = A.invokeAdapter({ ...demo, buildContribution: () => raw }, baseInput())
    ok(res.ok === true, '别名测试：invoke 成功')
    raw.geometries[0].points[0][0] = 999
    raw.geometries[0].closed = false
    raw.geometries.push({ kind: 'circle', center: [0, 0], radius: 1 })
    deepEq(res.contribution, { geometries: [{ kind: 'polyline', points: [[0, 0], [1, 0], [1, 1]], closed: true }] }, '返回贡献为独立归一对象（不引用适配器原数组）')
  }

  // ---- 适配器收到冻结深拷贝；不能改入参；调用方 input 不被冻结/修改
  {
    let seen = null
    const spy = {
      ...demo,
      buildContribution: (input) => {
        let mutationCaught = false
        try { input.part.parameters.outer[0][0] = 999 } catch { mutationCaught = true }
        let topCaught = false
        try { input.part = null } catch { topCaught = true }
        seen = {
          inputFrozen: Object.isFrozen(input),
          partFrozen: Object.isFrozen(input.part),
          parametersFrozen: Object.isFrozen(input.part.parameters),
          outerFrozen: Object.isFrozen(input.part.parameters.outer),
          pointFrozen: Object.isFrozen(input.part.parameters.outer[0]),
          instanceFrozen: Object.isFrozen(input.instance),
          viewFrozen: Object.isFrozen(input.view),
          requiredFrozen: Object.isFrozen(input.requiredCapabilities),
          inputKeys: Object.keys(input).sort(),
          partRef: input.part,
          mutationCaught,
          topCaught,
        }
        return { geometries: [] }
      },
    }
    const rawInput = baseInput()
    const before = cloneValue(rawInput)
    const res = A.invokeAdapter(spy, rawInput)
    eq(res.ok, true, '输入冻结 spy 调用成功')
    ok(seen.inputFrozen && seen.partFrozen && seen.parametersFrozen && seen.outerFrozen && seen.pointFrozen, 'input/part/parameters/outer/point 均深冻结')
    ok(seen.instanceFrozen && seen.viewFrozen && seen.requiredFrozen, 'instance/view/requiredCapabilities 均冻结')
    deepEq(seen.inputKeys, ['instance', 'part', 'requiredCapabilities', 'view'], 'input 键为 part/instance/view/requiredCapabilities')
    ok(seen.partRef !== rawInput.part, '适配器收到的是 input.part 的深拷贝')
    ok(seen.mutationCaught && seen.topCaught, '适配器修改冻结入参会抛错（不得依赖修改入参）')
    deepEq(rawInput, before, '调用方 input 不被修改')
    ok(!Object.isFrozen(rawInput) && !Object.isFrozen(rawInput.part) && !Object.isFrozen(rawInput.part.parameters.outer), '调用方 input 及其嵌套对象不被冻结')
  }

  // ---- 输入结构访问失败 → 结构化失败；能力不在 invoke 阶段校验
  {
    const badInput = {}
    Object.defineProperty(badInput, 'part', { get() { throw new Error('SECRET-INPUT-GET') }, enumerable: true })
    const res = A.invokeAdapter(demo, badInput)
    ok(res.ok === false && res.errorCount === 1, '输入 getter 抛错 → INVALID_FIELD_VALUE 失败')
    checkError(res.errors[0], { code: 'INVALID_FIELD_VALUE', path: '' }, '输入 getter 抛错错误')
    ok(!res.errors[0].message.includes('SECRET-INPUT-GET'), '输入 getter 抛错：不泄露原始异常文本')
    const topView = makeView('view:a-top', 'top', ['inst:a'])
    const ignoreCap = A.invokeAdapter(demo, { ...baseInput(), view: topView, requiredCapabilities: ['view:top'] })
    eq(ignoreCap.ok, true, 'invokeAdapter 只调用贡献函数（不在此处做能力协商；能力由 validateProjectAdapters 负责）')
    deepEq(ignoreCap.contribution.geometries[0].points, [[0, 0], [60, 0], [60, 25], [60, 25]].slice(0, 3).concat([[0, 25]]), 'demo 对 top 视图的贡献仍只由 outer 派生')
  }
})


// =========================================================================== 09 buildAdapterIR（demo）：成功映射 / 同源 / 确定性 / 失败定位 / 调用计数
await group('09 buildAdapterIR（demo）：成功映射、与 projectToIR 同源、确定性、失败定位、调用计数', () => {
  const reg = demoRegistry()
  const raw = gen10()
  const before = cloneValue(raw)
  const hashBefore = projectHash(raw)
  const normalized = normalizeProject(raw)
  const validation = A.validateProjectAdapters(raw, { registry: reg })
  eq(validation.ok, true, 'demo：GEN-P10 协议校验通过')

  const built = A.buildAdapterIR(raw, { registry: reg })
  ok(built !== null && typeof built === 'object' && built.ok === true, 'demo：buildAdapterIR ok:true')
  deepEq(Object.keys(built).sort(), ['errorCount', 'errors', 'ir', 'ok'], 'build 成功信封恰 {ok,errorCount,errors,ir}')
  eq(built.errorCount, 0, 'build 成功 errorCount=0')
  deepEq(built.errors, [], 'build 成功 errors=[]')
  const ir = built.ir
  deepEq(Object.keys(ir).sort(), ['annotations', 'elements', 'schema', 'specVersion', 'units'], 'IR 顶层恰 5 字段')
  eq(ir.schema, 'drawing-ir/1', 'IR schema')
  eq(ir.specVersion, '1.0', 'IR specVersion')
  eq(ir.units, 'mm', 'IR units')
  eq(ir.elements.length, 1, 'GEN-P10 + demo → 1 个 IR 元素（仅 outer polyline）')
  deepEq(ir.elements[0], {
    id: 'ir:el-0',
    type: 'polyline',
    owner: 'view:e1-front',
    transform: { translate: [80, 80], rotationDeg: 0, scale: 1 },
    layout: 'Model',
    layer: 'OUTLINE',
    linetype: 'Continuous',
    lineweight: 50,
    color: 256,
    points: [[0, 0], [60, 0], [60, 25], [0, 25]],
    closed: true,
  }, 'GEN-P10 元素完整形状（owner/transform/信封/points/closed）')
  ok(ir.elements[0].points !== raw.partDefinitions[0].parameters.outer, 'IR points 为深拷贝（不引用入参）')
  eq(ir.annotations.length, 1, 'IR annotations 保留 GEN-P10 的 1 条标注')
  deepEq(ir.annotations, normalized.annotations, 'IR annotations = 规范化项目 annotations 深拷贝')
  ok(ir.annotations !== normalized.annotations && ir.annotations[0] !== normalized.annotations[0], 'annotations 为深拷贝（非引用）')
  eq(ir.annotations[0].id, 'ann:demo-widget-install-note', 'annotation id 保留')
  eq(validateIR(ir).ok, true, 'build 产物通过 validateIR')

  const oracle = projectToIR(raw)
  ok(canonicalStringify(ir) === canonicalStringify(oracle), 'GEN-P10：协议 IR 与 projectToIR 规范 JSON 字节全等（demo 的 outer 同源）')
  deepEq(ir, oracle, 'GEN-P10：协议 IR 与 projectToIR 深度相等')

  const built2 = A.buildAdapterIR(raw, { registry: reg })
  ok(built2.ok === true && built2.ir !== ir, '重复 build 返回新 IR 对象')
  ok(canonicalStringify(built2.ir) === canonicalStringify(ir), '重复 build 规范 JSON 字节全等（确定性）')
  deepEq(raw, before, 'buildAdapterIR 不修改调用方项目')
  eq(projectHash(raw), hashBefore, 'buildAdapterIR 后项目哈希不变')
  eq(built2.projectHash, undefined, '成功结果不带 projectHash 字段')
  deepEq(A.listAdapters(reg), ['shaft', 'gearBlank', 'standardPart', 'customProfile', 'x-demo.widget'], 'build 后注册表 list 不变')

  // ---- 参数变化：finish/mountingHoles 不改几何；outer 变化改几何
  {
    const finishOnly = gen10()
    finishOnly.partDefinitions[0].parameters.finish = 'painted'
    const res = A.buildAdapterIR(finishOnly, { registry: reg })
    ok(res.ok === true, '仅 finish 改变：build 成功')
    ok(canonicalStringify(res.ir) === canonicalStringify(ir), '仅 finish 改变：IR 规范字节不变（finish 不造几何）')
    const holesOnly = gen10()
    holesOnly.partDefinitions[0].parameters.mountingHoles = [[1, 1], [2, 2], [3, 3]]
    const holesRes = A.buildAdapterIR(holesOnly, { registry: reg })
    ok(holesRes.ok === true && canonicalStringify(holesRes.ir) === canonicalStringify(ir), '仅 mountingHoles 改变：IR 不变（不猜孔半径、不生成孔圆）')
    const outerChanged = gen10()
    outerChanged.partDefinitions[0].parameters.outer = [[0, 0], [50, 0], [50, 30], [0, 30]]
    const outerRes = A.buildAdapterIR(outerChanged, { registry: reg })
    ok(outerRes.ok === true, 'outer 改变：build 成功')
    ok(canonicalStringify(outerRes.ir) !== canonicalStringify(ir), 'outer 改变：IR 规范字节变化（几何随显式参数变化）')
    deepEq(outerRes.ir.elements[0].points, [[0, 0], [50, 0], [50, 30], [0, 30]], 'outer 改变：points 反映新 outer')
    eq(outerRes.ir.elements[0].owner, 'view:e1-front', 'outer 改变：owner 不变')
  }

  // ---- 空贡献 → 合法空 elements（仍保留 annotations）
  {
    const emptyReg = newRegistryWith([demoDescriptor({ type: 'x-demo.emptygeom', buildContribution: () => ({ geometries: [] }) })])
    const emptyRaw = gen10()
    emptyRaw.partDefinitions[0].type = 'x-demo.emptygeom'
    const res = A.buildAdapterIR(emptyRaw, { registry: emptyReg })
    ok(res.ok === true && res.errorCount === 0, '空贡献项目：build 成功')
    deepEq(res.ir.elements, [], '空贡献 → elements:[]（不造占位元素）')
    eq(res.ir.annotations.length, 1, '空贡献仍保留 annotations')
    eq(validateIR(res.ir).ok, true, '空 elements IR 通过 validateIR')
  }

  // ---- 贡献失败：INVALID_FIELD_VALUE @ /views/<i>/instanceRefs/<j>、objectId=view.id、无 ir/counts、无部分 IR
  {
    const failingBuilders = [
      ['抛出异常', () => { throw new Error('SECRET-BUILD-DETAIL') }],
      ['返回 null', () => null],
      ['geometries 非数组', () => ({ geometries: 'x' })],
      ['闭合折线不足 3 点', () => ({ geometries: [{ kind: 'polyline', points: [[0, 0], [1, 1]], closed: true }] })],
      ['圆半径 0', () => ({ geometries: [{ kind: 'circle', center: [0, 0], radius: 0 }] })],
      ['圆心 NaN', () => ({ geometries: [{ kind: 'circle', center: [0, NaN], radius: 1 }] })],
      ['圆未知键', () => ({ geometries: [{ kind: 'circle', center: [0, 0], radius: 1, extra: 1 }] })],
      ['坐标 Infinity', () => ({ geometries: [{ kind: 'polyline', points: [[0, 0], [Infinity, 0]], closed: false }] })],
      ['第二图元非法', () => ({ geometries: [{ kind: 'circle', center: [0, 0], radius: 1 }, { kind: 'bogus' }] })],
    ]
    for (const [label, builder] of failingBuilders) {
      const failingReg = newRegistryWith([demoDescriptor({ type: 'x-demo.widget', buildContribution: builder })])
      const failingRaw = gen10()
      const failingBefore = cloneValue(failingRaw)
      const validateRes = A.validateProjectAdapters(failingRaw, { registry: failingReg })
      ok(validateRes.ok === true, `贡献失败（${label}）：validateProjectAdapters 仍通过（贡献阶段才拒绝）`)
      const res = A.buildAdapterIR(failingRaw, { registry: failingReg })
      ok(res !== null && typeof res === 'object' && res.ok === false, `贡献失败（${label}）：build 失败`)
      eq(res.errorCount, 1, `贡献失败（${label}）：errorCount=1`)
      eq(res.errors.length, 1, `贡献失败（${label}）：恰 1 条错误`)
      checkError(res.errors[0], {
        code: 'INVALID_FIELD_VALUE', path: '/views/0/instanceRefs/0', objectId: 'view:e1-front',
      }, `贡献失败（${label}）`)
      ok(res.errors[0].message.includes('buildContribution') || res.errors[0].message.includes('适配器'), `贡献失败（${label}）：message 说明贡献/适配器失败`)
      ok(!res.errors[0].message.includes('SECRET-BUILD-DETAIL'), `贡献失败（${label}）：不泄露原始异常文本`)
      checkHasNoIrOrCounts(res, `贡献失败（${label}）build`)
      eq(res.projectHash, validateRes.projectHash, `贡献失败（${label}）：保留 projectHash`)
      eq(res.projectId, 'variant-external-widget', `贡献失败（${label}）：保留 projectId`)
      deepEq(failingRaw, failingBefore, `贡献失败（${label}）：不修改入参`)
    }
  }

  // ---- 非首个实例失败：规范化 views → instanceRefs 顺序，精确定位 /views/1/instanceRefs/1；fail-fast
  {
    const twoInstanceProject = () => projectShell({
      parts: [demoPart()],
      instances: [
        makeInstance('inst:demo-widget-01', 'part:demo-widget'),
        makeInstance('inst:demo-widget-02', 'part:demo-widget'),
      ],
      views: [
        makeView('view:b-front', 'front', ['inst:demo-widget-01', 'inst:demo-widget-02']),
        makeView('view:a-front', 'front', ['inst:demo-widget-01']),
      ],
    })
    const calls = []
    const demoBase = createDemoWidgetAdapter()
    const failSecond = (input) => {
      calls.push(input.instance.id)
      if (input.instance.id === 'inst:demo-widget-02') throw new Error('fail-second-instance')
      return demoBase.buildContribution(input)
    }
    const failReg = newRegistryWith([demoDescriptor({ type: 'x-demo.widget', buildContribution: failSecond })])
    const raw2 = twoInstanceProject()
    eq(A.validateProjectAdapters(raw2, { registry: failReg }).ok, true, '两视图两实例校验通过')
    const res = A.buildAdapterIR(raw2, { registry: failReg })
    ok(res.ok === false && res.errorCount === 1, '第二视图第二实例失败 → 恰 1 条错误')
    checkError(res.errors[0], {
      code: 'INVALID_FIELD_VALUE', path: '/views/1/instanceRefs/1', objectId: 'view:b-front',
    }, '失败定位 /views/1/instanceRefs/1（规范化视图下标 + 声明顺序）')
    deepEq(calls, ['inst:demo-widget-01', 'inst:demo-widget-01', 'inst:demo-widget-02'], '调用顺序：a-front(01) → b-front(01) → b-front(02，失败)')
    checkHasNoIrOrCounts(res, '非首实例失败 build')
    ok(canonicalStringify(normalizeProject(raw2).views.map((view) => view.id)) === canonicalStringify(['view:a-front', 'view:b-front']), '规范化 views 顺序为 a-front,b-front')

    // fail-fast：首个调用即失败 → 只调用 1 次
    const calls2 = []
    const failFirstReg = newRegistryWith([demoDescriptor({ type: 'x-demo.widget', buildContribution: (input) => {
      calls2.push(input.instance.id); throw new Error('fail-first')
    } })])
    const resFirst = A.buildAdapterIR(twoInstanceProject(), { registry: failFirstReg })
    ok(resFirst.ok === false, '首实例失败 → build 失败')
    checkError(resFirst.errors[0], { code: 'INVALID_FIELD_VALUE', path: '/views/0/instanceRefs/0', objectId: 'view:a-front' }, '首实例失败定位 /views/0/instanceRefs/0')
    deepEq(calls2, ['inst:demo-widget-01'], 'fail-fast：首个失败实例后不再调用后续实例')
    checkHasNoIrOrCounts(resFirst, '首实例失败 build')
  }

  // ---- 调用计数：仅通过能力检查的视图被调用；每实例每视图一次；未引用零件不调用
  {
    const demoBase = createDemoWidgetAdapter()
    let builderCalls = 0
    const counting = demoDescriptor({
      type: 'x-demo.widget',
      buildContribution: (input) => { builderCalls += 1; return demoBase.buildContribution(input) },
    })
    const countReg = newRegistryWith([counting])
    const counted = gen10()
    eq(A.validateProjectAdapters(counted, { registry: countReg }).ok, true, '计数：单视图校验 ok')
    eq(builderCalls, 0, '计数：validate 不调用 builder')
    const one = A.buildAdapterIR(counted, { registry: countReg })
    eq(one.ok, true, '计数：单视图 build ok')
    eq(builderCalls, 1, '计数：单实例单视图 → buildContribution 调用 1 次')

    builderCalls = 0
    const twoViews = gen10()
    twoViews.views.push(makeView('view:z-front', 'front', ['inst:demo-widget-01'], { origin: [10, 10] }))
    const twoViewsRes = A.buildAdapterIR(twoViews, { registry: countReg })
    eq(twoViewsRes.ok, true, '计数：两个 front 视图 build ok')
    eq(builderCalls, 2, '计数：同一实例在两个视图各调用 1 次（共 2 次）')
    deepEq(twoViewsRes.ir.elements.map((el) => el.owner), ['view:e1-front', 'view:z-front'], '计数：两视图元素按规范化视图顺序')
    deepEq(twoViewsRes.ir.elements.map((el) => el.id), ['ir:el-0', 'ir:el-1'], '计数：两视图元素 id 连续')

    builderCalls = 0
    const twoInstances = gen10()
    twoInstances.instances.push(makeInstance('inst:demo-widget-02', 'part:demo-widget', [5, 6]))
    twoInstances.views[0].instanceRefs.push('inst:demo-widget-02')
    const twoInstancesRes = A.buildAdapterIR(twoInstances, { registry: countReg })
    eq(twoInstancesRes.ok, true, '计数：同一视图两实例 build ok')
    eq(builderCalls, 2, '计数：同一视图两实例 → 调用 2 次')
    eq(twoInstancesRes.ir.elements.length, 2, '计数：两实例 → 2 个元素')
    deepEq(twoInstancesRes.ir.elements[1].transform.translate, [85, 86], '第二实例 translate = origin + position（scale 1）')
    deepEq(twoInstancesRes.ir.elements[0].transform.translate, [80, 80], '第一实例 translate 不变')

    builderCalls = 0
    const unreferenced = gen10()
    const unreferencedPart = demoPart('part:zz-unreferenced')
    unreferencedPart.sourceRef = 'src:fixture-confirmed'
    unreferenced.partDefinitions.push(unreferencedPart)
    const unreferencedRes = A.buildAdapterIR(unreferenced, { registry: countReg })
    eq(unreferencedRes.ok, true, '计数：含未引用零件 build ok')
    eq(builderCalls, 1, '计数：未被任何视图引用的零件不调用 buildContribution')
    eq(unreferencedRes.ir.elements.length, 1, '计数：未引用零件不产生元素')
  }

  // ---- 参数校验器调用次数：每零件每次 validate 一次，不随视图数增加；build 内部再 validate 一次
  {
    const demoBase = createDemoWidgetAdapter()
    let validatorCalls = 0
    const countingValidator = (parameters, context) => {
      validatorCalls += 1
      return demoBase.validateParameters(parameters, context)
    }
    const countReg = newRegistryWith([demoDescriptor({ type: 'x-demo.widget', validateParameters: countingValidator })])
    const rawV = gen10()
    rawV.views.push(makeView('view:z-front', 'front', ['inst:demo-widget-01']))
    eq(A.validateProjectAdapters(rawV, { registry: countReg }).ok, true, '校验器计数：两视图校验 ok')
    eq(validatorCalls, 1, '校验器计数：两视图共享 1 个零件 → validateParameters 仅 1 次')
    validatorCalls = 0
    const builtV = A.buildAdapterIR(rawV, { registry: countReg })
    eq(builtV.ok, true, '校验器计数：build ok')
    eq(validatorCalls, 1, '校验器计数：buildAdapterIR 内部 validate 一次（每零件 1 次）')
  }

  // ---- 变换公式：与 projectToIR 同源（任意角度/比例/位置逐位相等）
  {
    const poses = [
      ['零位', 0, 0, 1, 1, [0, 0], [80, 80]],
      ['90/30/比例2', 90, 30, 2, 1, [3, 4], [10, 20]],
      ['180+180/比例1:2', 180, 180, 1, 2, [5, -7], [-3, 4]],
      ['270+180', 270, 180, 1, 1, [2, 3], [0, 0]],
      ['45+45/比例3:2', 45, 45, 3, 2, [1.5, -2.5], [12.25, -7.5]],
      ['30-90', 30, -90, 1, 1, [-4, 6], [100, -50]],
      ['450+0', 450, 0, 1, 1, [3, 4], [0, 0]],
      ['0+360', 0, 360, 1, 1, [3, 4], [0, 0]],
      ['负角 -90-45', -90, -45, 1, 1, [3, 4], [0, 0]],
    ]
    for (const [label, viewRot, instRot, num, den, position, origin] of poses) {
      const posed = gen10()
      posed.views[0].origin = [...origin]
      posed.views[0].rotationDeg = viewRot
      posed.views[0].scale = { numerator: num, denominator: den }
      posed.instances[0].position = [...position]
      posed.instances[0].rotationDeg = instRot
      const res = A.buildAdapterIR(posed, { registry: reg })
      ok(res.ok === true, `位姿（${label}）build ok`)
      const oracleEl = projectToIR(posed).elements[0]
      deepEq(res.ir.elements[0].transform, oracleEl.transform, `位姿（${label}）transform 与 projectToIR 逐位相等`)
      ok(!Object.is(res.ir.elements[0].transform.translate[0], -0) && !Object.is(res.ir.elements[0].transform.translate[1], -0), `位姿（${label}）translate 无 -0`)
      ok(!Object.is(res.ir.elements[0].transform.rotationDeg, -0), `位姿（${label}）rotationDeg 无 -0`)
    }
    const explicit = gen10()
    explicit.views[0].origin = [10, 20]
    explicit.views[0].rotationDeg = 90
    explicit.views[0].scale = { numerator: 2, denominator: 1 }
    explicit.instances[0].position = [3, 4]
    explicit.instances[0].rotationDeg = 30
    const explicitRes = A.buildAdapterIR(explicit, { registry: reg })
    deepEq(explicitRes.ir.elements[0].transform, { translate: [2, 26], rotationDeg: 120, scale: 2 }, '显式公式：[10,20]+2·R(90)·[3,4]=[2,26]；rotationDeg=120；scale=2')
    const half = gen10()
    half.views[0].origin = [-3, 4]
    half.views[0].rotationDeg = 180
    half.views[0].scale = { numerator: 1, denominator: 2 }
    half.instances[0].position = [5, -7]
    half.instances[0].rotationDeg = 180
    const halfRes = A.buildAdapterIR(half, { registry: reg })
    deepEq(halfRes.ir.elements[0].transform, { translate: [-5.5, 7.5], rotationDeg: 0, scale: 0.5 }, '180+180→rotationDeg 0；比例 1:2→0.5；translate 精确')
  }

  // ---- 元素顺序 / ID：规范化 views（按 id）→ instanceRefs 声明顺序（保序）→ 连续 ir:el-<n>
  {
    const ordered = projectShell({
      parts: [demoPart()],
      instances: [
        makeInstance('inst:b', 'part:demo-widget', [1, 0]),
        makeInstance('inst:a', 'part:demo-widget', [2, 0]),
      ],
      views: [
        makeView('view:z-front', 'front', ['inst:b', 'inst:a']),
        makeView('view:a-front', 'front', ['inst:a', 'inst:b']),
      ],
    })
    const res = A.buildAdapterIR(ordered, { registry: reg })
    ok(res.ok === true, '顺序测试 build ok')
    deepEq(res.ir.elements.map((el) => el.id), ['ir:el-0', 'ir:el-1', 'ir:el-2', 'ir:el-3'], '元素 id 从 0 连续')
    deepEq(res.ir.elements.map((el) => el.owner), ['view:a-front', 'view:a-front', 'view:z-front', 'view:z-front'], 'owner 按规范化 views 顺序，同视图内保序')
    deepEq(res.ir.elements.map((el) => el.transform.translate), [[2, 0], [1, 0], [1, 0], [2, 0]], 'instanceRefs 声明顺序（非 id 排序）决定元素顺序')
  }

  // ---- 防御：translate 溢出 → validateIR 失败并按 owner 映射回项目路径，无 ir
  {
    const overflow = projectShell({
      parts: [customProfilePart()],
      instances: [makeInstance('inst:plate-01', 'part:plate', [1e308, 1e308])],
      views: [makeView('view:a-front', 'front', ['inst:plate-01'], { origin: [1e308, 1e308], scale: { numerator: 1000, denominator: 1 } })],
    })
    const res = A.buildAdapterIR(overflow, { registry: builtinRegistry() })
    ok(res.ok === false, 'translate 有限输入溢出 → buildAdapterIR 防御失败')
    checkHasNoIrOrCounts(res, 'translate 溢出 build')
    ok(res.errorCount >= 1 && res.errors.length === res.errorCount, 'translate 溢出 errorCount/errors 一致')
    ok(res.errors.every((item) => item.path === '/views/0' && item.objectId === 'view:a-front'), 'IR 校验错误按 owner 映射到 /views/0 + objectId')
    ok(res.errors.every((item) => item.code === 'INVALID_FIELD_VALUE'), 'translate 溢出错误码 INVALID_FIELD_VALUE')
    ok(res.errors.some((item) => item.message.includes('translate') && item.message.includes('有限')), 'translate 溢出消息保留 IR 校验原因')
    eq(res.projectHash, projectHash(overflow), 'translate 溢出失败保留 projectHash')
  }
})


// =========================================================================== 10 内建协议对照：全部 04/05 正例
await group('10 内建协议对照：04/05 正例 validate ok 且内建-only IR 与 projectToIR 规范字节全等', () => {
  const reg = builtinRegistry()
  const builtinOnly = [
    ['04/minimal-valid.json', load04('minimal-valid.json'), 1, 0],
    ['04/full-valid.json', load04('full-valid.json'), 32, 8],
    ['GEN-P01-1e-base.json', GEN_POSITIVES['GEN-P01-1e-base.json'], 13, 0],
    ['GEN-P02-gear-fine-pitch.json', GEN_POSITIVES['GEN-P02-gear-fine-pitch.json'], 1, 0],
    ['GEN-P03-gear-coarse-module.json', GEN_POSITIVES['GEN-P03-gear-coarse-module.json'], 1, 0],
    ['GEN-P04-shaft-single.json', GEN_POSITIVES['GEN-P04-shaft-single.json'], 1, 0],
    ['GEN-P05-shaft-twelve-segments.json', GEN_POSITIVES['GEN-P05-shaft-twelve-segments.json'], 12, 0],
    ['GEN-P06-single-stage-two-shaft.json', GEN_POSITIVES['GEN-P06-single-stage-two-shaft.json'], 4, 0],
    ['GEN-P07-two-stage-three-shaft.json', GEN_POSITIVES['GEN-P07-two-stage-three-shaft.json'], 13, 0],
    ['GEN-P08-three-stage-four-shaft.json', GEN_POSITIVES['GEN-P08-three-stage-four-shaft.json'], 26, 0],
    ['GEN-P09-two-stage-shifted-center.json', GEN_POSITIVES['GEN-P09-two-stage-shifted-center.json'], 13, 0],
    ['GEN-P11-custom-profile-flange.json', GEN_POSITIVES['GEN-P11-custom-profile-flange.json'], 10, 0],
  ]
  for (const [name, raw, expectedElements, expectedAnnotations] of builtinOnly) {
    const normalized = normalizeProject(raw)
    const base = validateViewCombinations(raw, { registeredAdapters: A.listAdapters(reg) })
    ok(base.ok === true, `${name}：数据层+视图组合通过（内建-only）`)
    const verdict = A.validateProjectAdapters(raw, { registry: reg })
    ok(verdict.ok === true, `${name}：validateProjectAdapters ok`)
    deepEq(verdict, base, `${name}：协议校验通过结果与 validateViewCombinations 同形同值`)
    eq(verdict.errors.length, 0, `${name}：errors=[]`)
    deepEq(verdict.counts, {
      parts: normalized.partDefinitions.length,
      instances: normalized.instances.length,
      views: normalized.views.length,
      annotations: normalized.annotations.length,
    }, `${name}：counts 与规范化项目数量一致`)
    eq(verdict.projectHash, projectHash(raw), `${name}：projectHash 等于输入哈希`)

    const built = A.buildAdapterIR(raw, { registry: reg })
    ok(built.ok === true, `${name}：buildAdapterIR ok`)
    eq(built.errorCount, 0, `${name}：build errorCount=0`)
    deepEq(built.errors, [], `${name}：build errors=[]`)
    const ir = built.ir
    const oracle = projectToIR(raw)
    eq(canonicalStringify(ir), canonicalStringify(oracle), `${name}：协议 IR 与 projectToIR 规范 JSON 字节全等`)
    eq(ir.elements.length, expectedElements, `${name}：IR 元素数=${expectedElements}`)
    eq(ir.annotations.length, expectedAnnotations, `${name}：IR 标注数=${expectedAnnotations}`)
    eq(validateIR(ir).ok, true, `${name}：IR 通过 validateIR`)
    deepEq(ir.annotations, normalized.annotations, `${name}：annotations 为规范化项目深拷贝`)
    const builtAgain = A.buildAdapterIR(raw, { registry: reg })
    eq(canonicalStringify(builtAgain.ir), canonicalStringify(ir), `${name}：重复 build 规范字节全等`)
  }

  // ---- full-valid 覆盖面 sanity：5 类视图 + 7 类标注 + 9 视图/8 标注/6 零件
  {
    const full = load04('full-valid.json')
    const normalized = normalizeProject(full)
    deepEq([...new Set(normalized.views.map((view) => view.kind))].sort(),
      ['detail', 'end', 'front', 'section', 'top'], 'full-valid 覆盖 5 类视图')
    deepEq([...new Set(normalized.annotations.map((annotation) => annotation.kind))].sort(),
      ['balloon', 'datum', 'dimension', 'note', 'roughness', 'table', 'tolerance'], 'full-valid 覆盖 7 类标注')
    deepEq([...new Set(normalized.partDefinitions.map((part) => part.type))].sort(),
      ['customProfile', 'gearBlank', 'shaft', 'standardPart'], 'full-valid 覆盖四个内建零件类型')
    eq(normalized.views.length, 9, 'full-valid 规范化 views=9')
    eq(normalized.annotations.length, 8, 'full-valid 规范化 annotations=8')
    const fullRes = A.buildAdapterIR(full, { registry: reg })
    eq(fullRes.ir.elements.length, 32, 'full-valid：32 个 IR 元素')
    const owners = [...new Set(fullRes.ir.elements.map((el) => el.owner))].sort()
    ok(owners.length === 9 && owners.every((id) => id.startsWith('view:')), 'full-valid：32 个元素 owner 覆盖全部 9 个视图')
  }

  // ---- GEN-P10（注册 demo）：协议通过；IR 与 projectToIR 同源（outer 顶层桥接）
  {
    const demoReg = demoRegistry()
    const p10 = gen10()
    const data = validateProject(p10, { registeredAdapters: ['x-demo.widget'] })
    ok(data.ok === true, 'GEN-P10：旧接缝 validateProject(raw,{registeredAdapters:[x-demo.widget]}) 仍 ok')
    const verdict = A.validateProjectAdapters(p10, { registry: demoReg })
    eq(verdict.ok, true, 'GEN-P10 + demo：validateProjectAdapters ok')
    deepEq(verdict.counts, { parts: 1, instances: 1, views: 1, annotations: 1 }, 'GEN-P10 counts 1/1/1/1')
    eq(verdict.projectHash, projectHash(p10), 'GEN-P10 协议校验 projectHash')
    const built = A.buildAdapterIR(p10, { registry: demoReg })
    ok(built.ok === true && built.ir.elements.length === 1, 'GEN-P10 + demo：build 1 个元素')
    eq(canonicalStringify(built.ir), canonicalStringify(projectToIR(p10)), 'GEN-P10 + demo：IR 与 projectToIR 规范字节全等')
    eq(validateIR(built.ir).ok, true, 'GEN-P10 + demo：IR 合法')
    const builtinOnly = A.validateProjectAdapters(p10, { registry: reg })
    const base = validateViewCombinations(p10, { registeredAdapters: A.listAdapters(reg) })
    eq(builtinOnly.ok, false, 'GEN-P10 默认内建注册表：失败')
    deepEq(builtinOnly, base, 'GEN-P10 默认内建注册表：数据层 UNKNOWN_PART_TYPE 原样透传')
    checkError(builtinOnly.errors[0], { code: 'UNKNOWN_PART_TYPE', path: '/partDefinitions/0/type', objectId: 'part:demo-widget' }, 'GEN-P10 默认注册表错误')
    checkHasNoIrOrCounts(A.buildAdapterIR(p10, { registry: reg }), 'GEN-P10 默认注册表 build 失败')
  }

  // ---- 04 external-adapter-valid：数据层正例可复现；协议模式 demo 拒绝；默认注册表 UNKNOWN_PART_TYPE
  {
    const ext = load04('external-adapter-valid.json')
    const data = validateProject(ext, { registeredAdapters: ['x-demo.widget'] })
    eq(data.ok, true, '04 external-adapter-valid：旧 registeredAdapters 接缝 ok')
    eq(data.projectHash, 'bbddf61404a8884e4b12794cef4f5327364e8d03bd37103cc854e3bf2a52615a', '04 external-adapter-valid：项目哈希保持冻结值')
    const demoReg = demoRegistry()
    const verdict = A.validateProjectAdapters(ext, { registry: demoReg })
    ok(verdict.ok === false && verdict.errorCount === 3, '04 external-adapter-valid：协议模式 demo 拒绝（3 条参数问题）')
    ok(verdict.errors.every((item) => item.objectId === 'part:demo-widget'), '04 external-adapter-valid：错误 objectId=part:demo-widget')
    deepEq(verdict.errors.map((item) => item.code), ['DRAWING_DATA_INCOMPLETE', 'DRAWING_DATA_INCOMPLETE', 'UNKNOWN_FIELD'], '04 external-adapter-valid：错误码序列')
    checkHasNoIrOrCounts(A.buildAdapterIR(ext, { registry: demoReg }), '04 external-adapter-valid build 失败')
    const defaultVerdict = A.validateProjectAdapters(ext, { registry: reg })
    const base = validateViewCombinations(ext, { registeredAdapters: A.listAdapters(reg) })
    eq(defaultVerdict.ok, false, '04 external-adapter-valid：默认内建注册表失败')
    deepEq(defaultVerdict, base, '04 external-adapter-valid：默认内建注册表原样透传数据层失败')
    checkError(defaultVerdict.errors[0], { code: 'UNKNOWN_PART_TYPE', path: '/partDefinitions/0/type', objectId: 'part:demo-widget' }, '04 external-adapter-valid 默认注册表错误')
  }
})


// =========================================================================== 11 旧 cad_part 11 型金样回归 + parts/index.js 加法
const LEGACY_BASELINE = {
  "partTypes": [
    "gear",
    "internalGear",
    "rack",
    "shaft",
    "bolt",
    "nut",
    "washer",
    "key",
    "pin",
    "bearing",
    "spring"
  ],
  "records": [
    {
      "name": "shaft/default",
      "type": "shaft",
      "ok": false,
      "error": "轴段 segments 必填，例如 [{diameter:20,length:30},{diameter:30,length:40}]"
    },
    {
      "name": "shaft/segments",
      "type": "shaft",
      "ok": true,
      "keys": [
        "entities",
        "meta"
      ],
      "entities": 21,
      "bytes": 1549,
      "sha256": "8dd4e0ce5bb8202675b1b6e2afd12a96b20e04ed5de372f07be9936d9a40ad1f"
    },
    {
      "name": "shaft/alias-upper",
      "type": "SHAFT",
      "ok": true,
      "keys": [
        "entities",
        "meta"
      ],
      "entities": 9,
      "bytes": 762,
      "sha256": "e4e2ec5cebd227e6be504fc2763f01ab505571b192fa538e0c51e429a3f3eb96"
    },
    {
      "name": "bolt/default",
      "type": "bolt",
      "ok": true,
      "keys": [
        "entities",
        "meta"
      ],
      "entities": 12,
      "bytes": 1019,
      "sha256": "3b1824d4097dcf7d210590741ea1020da16683fcdc462d3f8039f1c1702dd8b9"
    },
    {
      "name": "bolt/explicit",
      "type": "bolt",
      "ok": true,
      "keys": [
        "entities",
        "meta"
      ],
      "entities": 13,
      "bytes": 1174,
      "sha256": "83a113f21468e9a7a26fadaf53c16dbd790d5205dbf5142be061433e72ea7fa8"
    },
    {
      "name": "nut/default",
      "type": "nut",
      "ok": true,
      "keys": [
        "entities",
        "meta"
      ],
      "entities": 14,
      "bytes": 1050,
      "sha256": "e64446961be71c0212ceb96e36249fb6ea4785afc80ea430b4c2d38a5e43a71a"
    },
    {
      "name": "nut/explicit",
      "type": "nut",
      "ok": true,
      "keys": [
        "entities",
        "meta"
      ],
      "entities": 14,
      "bytes": 1193,
      "sha256": "b340e94a1ddeb9a27e2c0432af99b61793c72921684fe38447c582de085c4da4"
    },
    {
      "name": "washer/default",
      "type": "washer",
      "ok": true,
      "keys": [
        "entities",
        "meta"
      ],
      "entities": 4,
      "bytes": 406,
      "sha256": "17607fc601800ea4447ae5cd0dead34ccc822018386a0f4e92d18477a5e866fe"
    },
    {
      "name": "key/default",
      "type": "key",
      "ok": true,
      "keys": [
        "entities",
        "meta"
      ],
      "entities": 5,
      "bytes": 541,
      "sha256": "ebbe3df7f6693ac18f5207f5b1e296259a4d2961b7850171cd2e32595ed4ec1e"
    },
    {
      "name": "pin/default",
      "type": "pin",
      "ok": true,
      "keys": [
        "entities",
        "meta"
      ],
      "entities": 2,
      "bytes": 332,
      "sha256": "4cb0964e1a02ecb98e54717d21da2c521241c5412217d48fa8a55b43c71bdd6b"
    },
    {
      "name": "bearing/default",
      "type": "bearing",
      "ok": true,
      "keys": [
        "entities",
        "meta"
      ],
      "entities": 19,
      "bytes": 1678,
      "sha256": "f31e2c9a1a3efd1ed28e5a0bc7848fcc7e275c41175d12f8d8cff5189c17a35d"
    },
    {
      "name": "spring/default",
      "type": "spring",
      "ok": true,
      "keys": [
        "entities",
        "meta"
      ],
      "entities": 11,
      "bytes": 1369,
      "sha256": "04f252219cc630d88220582555efe0c4818a3be9cf62a85054d5d19e8add1866"
    },
    {
      "name": "gear/machining-simplified",
      "type": "gear",
      "ok": true,
      "keys": [
        "degradedFromTrochoid",
        "entities",
        "geometryEntityCount",
        "meta",
        "mode",
        "rootStyle",
        "rootStyleRequested",
        "table",
        "warnings"
      ],
      "entities": 7,
      "bytes": 2253,
      "sha256": "cde28238322d49a967565b846aeb8bdcc2ffc259c22d5ff388737e86cfda5e23"
    },
    {
      "name": "gear/cutting-profile-fillet",
      "type": "gear",
      "ok": true,
      "keys": [
        "degradedFromTrochoid",
        "entities",
        "geometryEntityCount",
        "meta",
        "mode",
        "rootStyle",
        "rootStyleRequested",
        "table",
        "warnings"
      ],
      "entities": 6,
      "bytes": 28796,
      "sha256": "a36221b854b585727ca14a46506c0c77f2337fc6a4ea09e6e5d9926bad219dc4"
    },
    {
      "name": "internalGear/profile",
      "type": "internalGear",
      "ok": true,
      "keys": [
        "degradedFromTrochoid",
        "entities",
        "geometryEntityCount",
        "meta",
        "mode",
        "normalizedParams",
        "rootStyle",
        "rootStyleRequested",
        "table",
        "warnings"
      ],
      "entities": 6,
      "bytes": 34788,
      "sha256": "4ce922119bbf9e39bd101e2ebc7f1faf148f1fa62149f0e9865c6828f3444e40"
    },
    {
      "name": "rack/simplified",
      "type": "rack",
      "ok": true,
      "keys": [
        "degradedFromTrochoid",
        "entities",
        "geometryEntityCount",
        "meta",
        "mode",
        "normalizedParams",
        "rootStyle",
        "rootStyleRequested",
        "table",
        "warnings"
      ],
      "entities": 4,
      "bytes": 16566,
      "sha256": "5c0bc3c755c9013d733dbef8145adf916a2735fe2ed6d04578ce046ba31f1184"
    }
  ],
  "errors": [
    {
      "name": "unknown-type",
      "threw": true,
      "message": "未知零件类型 \"nope\"；可用：gear、internalGear、rack、shaft、bolt、nut、washer、key、pin、bearing、spring"
    },
    {
      "name": "gear/missing-options",
      "threw": true,
      "message": "gear 需要已解析的齿轮控制面 options.gear{process,mode,rootStyle}"
    },
    {
      "name": "gear/empty-options",
      "threw": true,
      "message": "gear 需要已解析的齿轮控制面 options.gear{process,mode,rootStyle}"
    },
    {
      "name": "gear/null-control",
      "threw": true,
      "message": "gear 需要已解析的齿轮控制面 options.gear{process,mode,rootStyle}"
    },
    {
      "name": "internalGear/missing-options",
      "threw": true,
      "message": "internalGear 需要已解析的齿轮控制面 options.gear{process,mode,rootStyle}"
    },
    {
      "name": "shaft/bad-diameter",
      "threw": true,
      "message": "第 1 段直径 diameter 必须是正数（单位 mm），收到 0"
    },
    {
      "name": "bolt/bad-diameter",
      "threw": true,
      "message": "diameter（螺纹公称直径 d） 必须是正数（单位 mm），收到 0"
    }
  ]
}

await group('11 旧 cad_part 11 型 buildPart 金样回归 + parts/index.js 加法导出/复用接线', async () => {
  const expectedTypes = ['gear', 'internalGear', 'rack', 'shaft', 'bolt', 'nut', 'washer', 'key', 'pin', 'bearing', 'spring']
  const expectedEntries = {
    gear: { module: './gear.js', build: 'buildGearV2' },
    internalGear: { module: './typed-gear.js', build: 'buildInternalGearV2' },
    rack: { module: './typed-gear.js', build: 'buildRackV2' },
    shaft: { module: './shaft.js', build: 'buildShaft' },
    bolt: { module: './fasteners.js', build: 'buildBolt' },
    nut: { module: './fasteners.js', build: 'buildNut' },
    washer: { module: './fasteners.js', build: 'buildWasher' },
    key: { module: './fasteners.js', build: 'buildKey' },
    pin: { module: './fasteners.js', build: 'buildPin' },
    bearing: { module: './bearing.js', build: 'buildBearing' },
    spring: { module: './spring.js', build: 'buildSpring' },
  }
  deepEq([...Parts.PART_TYPES], expectedTypes, 'PART_TYPES 仍恰为 11 个旧名/原顺序')
  eq(Parts.PART_TYPES.length, 11, 'PART_TYPES.length=11')
  ok(Array.isArray(Parts.PART_TYPES), 'PART_TYPES 仍为数组')
  deepEq([...Parts.LEGACY_PART_TYPES], expectedTypes, 'LEGACY_PART_TYPES 与 PART_TYPES 同序同值')
  ok(Object.isFrozen(Parts.LEGACY_PART_TYPES), 'LEGACY_PART_TYPES 冻结')
  ok(Object.isFrozen(Parts.PART_REGISTRY), 'PART_REGISTRY 冻结')
  deepEq(Object.keys(Parts.PART_REGISTRY), expectedTypes, 'PART_REGISTRY 键为旧 11 型原顺序')
  for (const type of expectedTypes) {
    const entry = Parts.PART_REGISTRY[type]
    ok(Object.isFrozen(entry), `PART_REGISTRY.${type} 冻结`)
    deepEq(entry, expectedEntries[type], `PART_REGISTRY.${type} 条目未变`)
    const resolved = Parts.resolveLegacyPartEntry(type)
    ok(resolved !== undefined && resolved.type === type, `resolveLegacyPartEntry(${type}) 规范名`)
    ok(resolved.entry === Parts.PART_REGISTRY[type], `resolveLegacyPartEntry(${type}).entry 是同一冻结条目`)
  }
  let mutationThrew = false
  try { Parts.PART_REGISTRY.shaft = { module: './x.js', build: 'x' } } catch { mutationThrew = true }
  ok(mutationThrew && Parts.PART_REGISTRY.shaft.build === 'buildShaft', 'PART_REGISTRY 不可被改写')
  mutationThrew = false
  try { Parts.PART_REGISTRY.shaft.build = 'x' } catch { mutationThrew = true }
  ok(mutationThrew, 'PART_REGISTRY 条目不可被改写')

  deepEq(Parts.resolveLegacyPartEntry('SHAFT'), { type: 'shaft', entry: Parts.PART_REGISTRY.shaft }, "别名 'SHAFT' → shaft")
  deepEq(Parts.resolveLegacyPartEntry(' InternalGear '), { type: 'internalGear', entry: Parts.PART_REGISTRY.internalGear }, "别名 ' InternalGear ' → internalGear")
  eq(Parts.resolveLegacyPartEntry('rAcK').type, 'rack', "别名 'rAcK' → rack")
  eq(Parts.resolveLegacyPartEntry('  spring ').type, 'spring', "别名 '  spring ' → spring")
  for (const bad of ['nope', '', '   ', null, undefined, 42, {}, 'shafts']) {
    eq(Parts.resolveLegacyPartEntry(bad), undefined, '未知/空类型 resolveLegacyPartEntry → undefined')
  }

  // ---- 动态加载辅助：与 buildPart 等价、错误文本同口径
  const shaftBuilder = await Parts.loadLegacyPartBuilder(Parts.PART_REGISTRY.shaft)
  eq(typeof shaftBuilder, 'function', 'loadLegacyPartBuilder(shaft) 返回函数')
  eq(shaftBuilder.name, 'buildShaft', 'loadLegacyPartBuilder(shaft) 是 buildShaft')
  {
    const params = { segments: [{ diameter: 20, length: 30 }, { diameter: 30, length: 40 }] }
    const direct = shaftBuilder(params)
    const via = await Parts.buildPart('shaft', params)
    deepEq(via.entities, direct.entities, 'buildPart 与直接 builder 的 shaft entities 相等')
    deepEq(via.meta, direct.meta, 'buildPart 与直接 builder 的 shaft meta 相等')
    eq(via.entities.length, direct.entities.length, 'buildPart shaft 实体数一致')
    ok(!Object.hasOwn(via, 'warnings'), 'shaft 无 warnings 时不出现 warnings 字段（旧规则）')
  }
  {
    const gearBuilder = await Parts.loadLegacyPartBuilder(Parts.PART_REGISTRY.gear)
    eq(typeof gearBuilder, 'function', 'loadLegacyPartBuilder(gear) 返回函数')
    const params = { module: 2, teeth: 20 }
    const control = { process: 'machining', mode: 'simplified', rootStyle: 'none' }
    const direct = gearBuilder(params, control)
    const via = await Parts.buildPart('gear', params, { gear: control })
    deepEq(via.entities, direct.entities, 'buildPart 与直接 builder 的 gear entities 相等')
    deepEq(via.meta, direct.meta, 'buildPart 与直接 builder 的 gear meta 相等')
    deepEq(via.warnings, direct.warnings, 'buildPart 与直接 builder 的 gear warnings 相等')
    ok(Array.isArray(via.warnings), '齿轮族 warnings 恒为数组')
    deepEq(Object.keys(via).sort(), LEGACY_BASELINE.records.find((r) => r.name === 'gear/machining-simplified').keys, '齿轮族结果全字段透传（键集合=金样）')
  }
  await rejectsAsync(() => Parts.loadLegacyPartBuilder({ module: './no-such-module.js', build: 'x' }),
    (error) => error.message.startsWith('零件模块 ./no-such-module.js 加载失败：'), 'loadLegacyPartBuilder 模块加载失败错误文本')
  await rejectsAsync(() => Parts.loadLegacyPartBuilder({ module: './shaft.js', build: 'noSuchFunction' }),
    (error) => error.message === '零件模块 ./shaft.js 缺少函数 noSuchFunction', 'loadLegacyPartBuilder 缺函数错误文本')
  await rejectsAsync(() => Parts.loadLegacyPartBuilder(null),
    (error) => error.message === '旧零件分发表条目必须是 {module, build} 字符串对', 'loadLegacyPartBuilder 非法条目错误文本')

  // ---- 16 条金样记录：实体数/规范字节/sha256/键集合逐项一致
  const gearCtl = (process, mode, rootStyle) => ({ gear: { process, mode, rootStyle } })
  const recordCases = [
    ['shaft/segments', 'shaft', { segments: [{ diameter: 20, length: 30 }, { diameter: 30, length: 40 }], keyways: [{ segment: 2, length: 18, depth: 4 }] }],
    ['shaft/alias-upper', 'SHAFT', { segments: [{ diameter: 16, length: 25 }], chamfer: 0 }],
    ['bolt/default', 'bolt', {}],
    ['bolt/explicit', 'bolt', { diameter: 16, length: 80, threadLength: 30, label: true }],
    ['nut/default', 'nut', {}],
    ['nut/explicit', 'nut', { diameter: 16, thickness: 20 }],
    ['washer/default', 'washer', {}],
    ['key/default', 'key', {}],
    ['pin/default', 'pin', {}],
    ['bearing/default', 'bearing', {}],
    ['spring/default', 'spring', {}],
    ['gear/machining-simplified', 'gear', { module: 2, teeth: 20 }, gearCtl('machining', 'simplified', 'none')],
    ['gear/cutting-profile-fillet', 'gear', { module: 3, teeth: 24 }, gearCtl('cutting', 'profile', 'fillet')],
    ['internalGear/profile', 'internalGear', { module: 3, teeth: 40 }, gearCtl('cutting', 'profile', 'none')],
    ['rack/simplified', 'rack', { module: 2, teeth: 20 }, gearCtl('cutting', 'profile', 'none')],
  ]
  ok(LEGACY_BASELINE.records.length === 16, '内嵌 lead 基线含 16 条成功记录')
  for (const [name, type, params, options] of recordCases) {
    const record = LEGACY_BASELINE.records.find((item) => item.name === name)
    ok(record !== undefined && record.ok === true, `金样 ${name} 存在且 ok`)
    let result
    let threw = false
    try {
      result = options === undefined ? await Parts.buildPart(type, params) : await Parts.buildPart(type, params, options)
    } catch { threw = true }
    ok(!threw, `金样 ${name}：buildPart 不抛`)
    const canonical = canonicalStringify(result)
    eq(result.entities.length, record.entities, `金样 ${name}：实体数=${record.entities}`)
    eq(Buffer.byteLength(canonical, 'utf8'), record.bytes, `金样 ${name}：规范字节=${record.bytes}`)
    eq(sha256(canonical), record.sha256, `金样 ${name}：sha256 与开工基线一致`)
    deepEq(Object.keys(result).sort(), record.keys, `金样 ${name}：结果键集合与基线一致`)
    ok(Array.isArray(result.entities) && result.entities.length > 0, `金样 ${name}：entities 非空数组`)
    ok(result.meta !== null && typeof result.meta === 'object', `金样 ${name}：meta 为对象`)
  }

  // ---- 7 条金样异常文本逐字一致（未知类型、齿轮族缺 options.gear、缺尺寸）
  const errorCases = [
    ['unknown-type', () => Parts.buildPart('nope', {})],
    ['gear/missing-options', () => Parts.buildPart('gear', { module: 2, teeth: 20 })],
    ['gear/empty-options', () => Parts.buildPart('gear', { module: 2, teeth: 20 }, {})],
    ['gear/null-control', () => Parts.buildPart('gear', { module: 2, teeth: 20 }, { gear: null })],
    ['internalGear/missing-options', () => Parts.buildPart('internalGear', {}, {})],
    ['shaft/bad-diameter', () => Parts.buildPart('shaft', { segments: [{ diameter: 0, length: 10 }] })],
    ['bolt/bad-diameter', () => Parts.buildPart('bolt', { diameter: 0 })],
  ]
  ok(LEGACY_BASELINE.errors.length === 7, '内嵌 lead 基线含 7 条异常记录')
  for (const [name, invoke] of errorCases) {
    const expected = LEGACY_BASELINE.errors.find((item) => item.name === name)
    ok(expected !== undefined && expected.threw === true, `金样异常 ${name} 存在且 threw`)
    await rejectsAsync(invoke, (error) => error.message === expected.message, `金样异常 ${name}：错误文本逐字一致`)
  }
  const shaftDefault = LEGACY_BASELINE.records.find((item) => item.name === 'shaft/default')
  ok(shaftDefault !== undefined && shaftDefault.ok === false, '金样 shaft/default 为失败记录')
  await rejectsAsync(() => Parts.buildPart('shaft', {}),
    (error) => error.message === shaftDefault.error, 'shaft 缺 segments：错误文本与金样逐字一致')
  for (const type of ['gear', 'internalGear', 'rack']) {
    await rejectsAsync(() => Parts.buildPart(type, {}), /需要已解析的齿轮控制面 options\.gear/, `${type} 无 options.gear 仍拒绝`)
    await rejectsAsync(() => Parts.buildPart(type, {}, { gear: null }), /需要已解析的齿轮控制面 options\.gear/, `${type} options.gear=null 仍拒绝`)
  }
  {
    const a = await Parts.buildPart('SHAFT', { segments: [{ diameter: 16, length: 25 }], chamfer: 0 })
    const b = await Parts.buildPart(' shaft ', { segments: [{ diameter: 16, length: 25 }], chamfer: 0 })
    deepEq(a, b, "旧类型大小写/空白别名（'SHAFT' / ' shaft '）仍归一为同一结果")
  }
  deepEq([...Parts.PART_TYPES], expectedTypes, '全部旧型调用后 PART_TYPES 仍不变')

  // ---- lib/adapters 经内部 legacy-link 实际复用 parts/index.js 的加法导出
  ok(LegacyLink.LEGACY_RESERVED_TYPES === Parts.LEGACY_PART_TYPES, 'legacy-link 复用同一 LEGACY_PART_TYPES 冻结引用')
  ok(LegacyLink.LEGACY_REGISTRY_SNAPSHOT === Parts.PART_REGISTRY, 'legacy-link 复用同一 PART_REGISTRY 冻结引用')
  eq(LegacyLink.isReservedLegacyType('bolt'), true, 'legacy-link 保留名判定 bolt=true')
  eq(LegacyLink.isReservedLegacyType(' SHAFT '), true, 'legacy-link 保留名判定（别名归一）SHAFT=true')
  eq(LegacyLink.isReservedLegacyType('gearBlank'), false, 'legacy-link 不把内建适配器名当旧类型（gearBlank=false）')
  eq(LegacyLink.isReservedLegacyType('x-demo.widget'), false, 'legacy-link 不把外部类型当旧类型')
  deepEq(LegacyLink.legacyReservedTypeNames(), expectedTypes, 'legacy-link 旧类型名列表与 PART_TYPES 一致')
  ok(LegacyLink.legacyEntryOf('SHAFT') === Parts.PART_REGISTRY.shaft, 'legacy-link.legacyEntryOf 经同一规范化命中旧条目')
  const linkedBuilder = await LegacyLink.loadLegacyBuilderViaSharedDispatch('shaft')
  eq(typeof linkedBuilder, 'function', 'legacy-link 经共享动态加载辅助取得 builder')
  ok(linkedBuilder === shaftBuilder, 'legacy-link 取得的 builder 与 parts.loadLegacyPartBuilder 为同一函数（共享 import 缓存）')
  const linkedResult = linkedBuilder({ segments: [{ diameter: 16, length: 25 }], chamfer: 0 })
  ok(linkedResult.entities.length > 0, 'legacy-link builder 可直接构建旧 shaft')
})


// =========================================================================== 12 规模与确定性（20 实例 × 16 图元 = 320 元素）
await group('12 规模/确定性：20 实例×16 图元、重复构建规范字节全等、耗时可接受', () => {
  const demoBase = createDemoWidgetAdapter()
  let builderCalls = 0
  const bulkBuilder = (input) => {
    builderCalls += 1
    const index = Math.round(input.instance.position[0] / 10)
    const geometries = []
    for (let k = 0; k < 16; k += 1) {
      if (k % 2 === 0) geometries.push({ kind: 'circle', center: [k, index], radius: 1 + k / 100 })
      else geometries.push({ kind: 'polyline', points: [[0, 0], [k, 0], [k, 1]], closed: true })
    }
    return { geometries }
  }
  const bulkReg = newRegistryWith([demoDescriptor({ type: 'x-demo.bulk', buildContribution: bulkBuilder })])
  const instances = []
  const refs = []
  for (let i = 1; i <= 20; i += 1) {
    const id = `inst:bulk-${String(i).padStart(2, '0')}`
    instances.push(makeInstance(id, 'part:bulk', [i * 10, 20]))
    refs.push(id)
  }
  const raw = projectShell({
    projectId: 'adapter-bulk-project',
    parts: [basePart('part:bulk', 'x-demo.bulk', validDemoParams())],
    instances,
    views: [makeView('view:a-front', 'front', refs, { origin: [100, 50] })],
  })
  const before = cloneValue(raw)
  const hashBefore = projectHash(raw)
  const started = performance.now()
  const verdict = A.validateProjectAdapters(raw, { registry: bulkReg })
  ok(verdict.ok === true, '批量项目：validateProjectAdapters ok')
  eq(verdict.counts.parts, 1, '批量项目 counts.parts=1')
  eq(verdict.counts.instances, 20, '批量项目 counts.instances=20')
  eq(verdict.counts.views, 1, '批量项目 counts.views=1')
  const built1 = A.buildAdapterIR(raw, { registry: bulkReg })
  const elapsedMs = performance.now() - started
  ok(built1.ok === true, '批量项目：buildAdapterIR ok')
  eq(built1.ir.elements.length, 320, '批量项目：20×16=320 个 IR 元素')
  eq(builderCalls, 20, '批量项目：每个实例恰调用 1 次（共 20 次）')
  deepEq(built1.ir.elements.map((el) => el.id).slice(0, 3), ['ir:el-0', 'ir:el-1', 'ir:el-2'], '批量项目：id 前缀连续')
  eq(built1.ir.elements[319].id, 'ir:el-319', '批量项目：最后一个 id=ir:el-319')
  ok(built1.ir.elements.every((el) => el.owner === 'view:a-front'), '批量项目：全部 owner=view:a-front')
  eq(built1.ir.elements.filter((el) => el.type === 'circle').length, 160, '批量项目：160 个 circle')
  eq(built1.ir.elements.filter((el) => el.type === 'polyline').length, 160, '批量项目：160 个 polyline')
  deepEq(built1.ir.elements[0].transform, { translate: [110, 70], rotationDeg: 0, scale: 1 }, '批量项目：首实例 translate=[100,50]+[10,20]')
  deepEq(built1.ir.elements[16].transform, { translate: [120, 70], rotationDeg: 0, scale: 1 }, '批量项目：第二实例元素从 16 开始 translate=[120,70]')
  eq(validateIR(built1.ir).ok, true, '批量项目：IR 通过 validateIR')
  ok(elapsedMs < 5000, `批量项目：首次 validate+build 耗时 ${elapsedMs.toFixed(1)}ms < 5000ms`)

  const canonical1 = canonicalStringify(built1.ir)
  const built2 = A.buildAdapterIR(raw, { registry: bulkReg })
  const built3 = A.buildAdapterIR(raw, { registry: bulkReg })
  eq(canonicalStringify(built2.ir), canonical1, '批量项目：第二次构建规范字节全等')
  eq(canonicalStringify(built3.ir), canonical1, '批量项目：第三次构建规范字节全等')
  eq(builderCalls, 60, '批量项目：三次构建共 60 次 builder 调用')
  deepEq(built2.ir, built1.ir, '批量项目：重复构建深度相等')
  ok(built2.ir !== built1.ir && built2.ir.elements !== built1.ir.elements, '批量项目：重复构建返回新对象/新数组')

  // 独立注册表 + 独立但相等的项目副本 → 同样规范字节
  const rawCopy = cloneValue(raw)
  const bulkReg2 = newRegistryWith([demoDescriptor({ type: 'x-demo.bulk', buildContribution: bulkBuilder })])
  const builtCopy = A.buildAdapterIR(rawCopy, { registry: bulkReg2 })
  eq(canonicalStringify(builtCopy.ir), canonical1, '批量项目：独立注册表/独立项目副本 → 规范字节全等（确定性）')
  deepEq(raw, before, '批量项目：入参项目未被修改')
  eq(projectHash(raw), hashBefore, '批量项目：projectHash 未被修改')
  deepEq(A.listAdapters(bulkReg), ['shaft', 'gearBlank', 'standardPart', 'customProfile', 'x-demo.bulk'], '批量项目：注册表最终内容')
})

// =========================================================================== 13 边界：非法项目/透传/不修改/返回形状
await group('13 边界：非法项目透传、视图组合失败透传、返回形状、入参/注册表不变', () => {
  const reg = demoRegistry()
  for (const badProject of [null, undefined, [], 42, 'x', true]) {
    let data
    let res
    let threw = false
    try {
      data = validateViewCombinations(badProject, { registeredAdapters: A.listAdapters(reg) })
      res = A.validateProjectAdapters(badProject, { registry: reg })
    } catch { threw = true }
    ok(!threw, `非法项目（${badProject === null ? 'null' : typeof badProject}）：不抛普通异常`)
    deepEq(res, data, `非法项目（${badProject === null ? 'null' : typeof badProject}）：validateViewCombinations 结果原样透传`)
    eq(res.ok, false, '非法项目：ok:false')
    ok(res.errorCount === res.errors.length && res.errorCount >= 1, '非法项目：errorCount 与 errors 一致')
    checkHasNoIrOrCounts(A.buildAdapterIR(badProject, { registry: reg }), '非法项目 build 失败')
  }

  // ---- 视图组合失败（对齐环）在数据层通过后由 -11 拒绝 → 原样透传，不追加适配器错误
  {
    const cycle = projectShell({
      parts: [customProfilePart()],
      instances: [makeInstance('inst:plate-01', 'part:plate')],
      views: [
        makeView('view:a-front', 'front', ['inst:plate-01'], { alignment: { viewRef: 'view:b-front', mode: 'sameX' } }),
        makeView('view:b-front', 'front', ['inst:plate-01'], { alignment: { viewRef: 'view:a-front', mode: 'sameX' } }),
      ],
    })
    ok(validateProject(cycle).ok === true, '对齐环样例：数据层 validateProject ok')
    const base = validateViewCombinations(cycle, { registeredAdapters: A.listAdapters(reg) })
    ok(base.ok === false && base.errors[0].code === 'UNSUPPORTED_VIEW_COMBINATION', '对齐环：-11 视图组合拒绝')
    const res = A.validateProjectAdapters(cycle, { registry: reg })
    deepEq(res, base, '对齐环：validateProjectAdapters 原样透传 -11 失败（不追加/不改写）')
    eq(res.errorCount, base.errors.length, '对齐环：errorCount 原样')
    ok(res.errors.every((item) => item.code === 'UNSUPPORTED_VIEW_COMBINATION'), '对齐环：不追加适配器错误')
    checkHasNoIrOrCounts(res, '对齐环 validate')
    deepEq(A.buildAdapterIR(cycle, { registry: reg }), base, '对齐环：buildAdapterIR 也原样透传')
  }

  // ---- 成功/失败返回形状与键集合
  {
    const p10 = gen10()
    const okRes = A.validateProjectAdapters(p10, { registry: reg })
    deepEq(Object.keys(okRes).sort(), ['counts', 'errors', 'ok', 'projectHash', 'projectId'], 'validate 成功结果键集合')
    deepEq(Object.keys(okRes.counts), ['parts', 'instances', 'views', 'annotations'], 'counts 键集合 parts/instances/views/annotations')
    eq(okRes.projectId, 'variant-external-widget', 'validate 成功带 projectId')
    const failRes = A.validateProjectAdapters(cloneValue(NEG05_FIXTURES['adapter-capability-unsupported.json']), { registry: reg })
    deepEq(Object.keys(failRes).sort(), ['errorCount', 'errors', 'ok', 'projectHash', 'projectId'], 'validate 失败结果键集合（无 counts）')
    deepEq(Object.keys(A.buildAdapterIR(p10, { registry: reg })).sort(), ['errorCount', 'errors', 'ir', 'ok'], 'build 成功结果键集合')
  }

  // ---- 额外 options 键被忽略；只用 registry
  {
    const p10 = gen10()
    const plain = A.validateProjectAdapters(p10, { registry: reg })
    const extra = A.validateProjectAdapters(p10, { registry: reg, registeredAdapters: ['x-nope.nope'], extra: true })
    deepEq(extra, plain, 'options 的额外键（含 registeredAdapters）被忽略，只用 registry')
    eq(A.buildAdapterIR(p10, { registry: reg, registeredAdapters: [] }).ok, true, 'buildAdapterIR 只看 options.registry（额外键忽略）')
  }

  // ---- validate/build 不改入参、不改注册表；重复调用结果一致
  {
    const full = load04('full-valid.json')
    const fullBefore = cloneValue(full)
    const hashBefore = projectHash(full)
    const snapBefore = registrySnapshot(reg)
    const validate1 = A.validateProjectAdapters(full, { registry: reg })
    const validate2 = A.validateProjectAdapters(full, { registry: reg })
    eq(validate1.ok, true, 'full-valid validate ok')
    deepEq(validate1, validate2, '重复 validate 结果深度相等')
    eq(validate1.projectHash, hashBefore, 'full-valid validate 保留哈希')
    const build1 = A.buildAdapterIR(full, { registry: reg })
    eq(build1.ok, true, 'full-valid build ok')
    eq(canonicalStringify(build1.ir), canonicalStringify(projectToIR(full)), 'full-valid build 与 projectToIR 字节全等')
    deepEq(full, fullBefore, 'full-valid：validate+build 后入参项目未被修改')
    eq(projectHash(full), hashBefore, 'full-valid：projectHash 不变')
    const snapAfter = registrySnapshot(reg)
    deepEq(snapAfter.types, snapBefore.types, 'validate+build 后注册表 list 不变')
    ok(snapAfter.defs.every((item, index) => item === snapBefore.defs[index]), 'validate+build 后注册表定义引用不变')
  }

  // ---- 无 any 普通异常：对各类畸形 options 只返回结构化结果
  {
    const weirdOptions = [
      { registry: [] }, { registry: 'x' }, { registry: 7 }, { registry: () => {} },
      { registry: new Map() }, { get registry() { throw new Error('SECRET-OPTIONS') } },
    ]
    for (const options of weirdOptions) {
      let threw = false
      let res
      try { res = A.validateProjectAdapters(load04('minimal-valid.json'), options) } catch { threw = true }
      ok(!threw, '畸形 options：validateProjectAdapters 不抛')
      ok(res !== null && typeof res === 'object' && res.ok === false, '畸形 options：按空注册表失败关闭')
      eq(res.errors.length, 1, '畸形 options：仅 1 条零件错误（不追加能力错误）')
      eq(res.errors[0].code, 'UNKNOWN_PART_TYPE', '畸形 options：UNKNOWN_PART_TYPE')
    }
  }
})

// =========================================================================== finalize
const elapsedMs = performance.now() - startedAt
console.log('')
if (failedGroupCount > 0) {
  console.log(`FAILURES (${failedGroupCount}):`)
  for (const failure of failures) console.log(`  - ${failure.name}: ${failure.message}`)
}
const summary = {
  groups: groupCount,
  passed: groupCount - failedGroupCount,
  failed: failedGroupCount,
  assertions: assertionCount,
  durationMs: Number(elapsedMs.toFixed(1)),
  timings,
}
console.log(`ADAPTER_PROTOCOL_TESTS groups=${summary.groups} passed=${summary.passed} failed=${summary.failed} assertions=${summary.assertions} durationMs=${summary.durationMs}`)
console.log(`ADAPTER_PROTOCOL_SUMMARY ${JSON.stringify(summary)}`)
process.exitCode = failedGroupCount === 0 ? 0 : 1