/**
 * 输入：键盘、鼠标（指针锁定）与可选的手柄。
 * 只负责采集状态，不做任何游戏逻辑；每帧末尾调用 update() 清除「本帧按下」类边沿。
 */

export interface InputState {
  /** 水平移动 -1..1（D 为正） */
  moveX: number;
  /** 前后移动 -1..1（W 为正） */
  moveZ: number;
  sprint: boolean;
  jumpHeld: boolean;
  /** 本帧刚按下 */
  jumpPressed: boolean;
  interactPressed: boolean;
  attackPressed: boolean;
  attackHeld: boolean;
  equipPressed: boolean;
  inventoryPressed: boolean;
  mapPressed: boolean;
  pausePressed: boolean;
  /** 本帧累积的鼠标位移（像素） */
  mouseDX: number;
  mouseDY: number;
  wheel: number;
  pointerLocked: boolean;
  /** 任意键按下（用于「按任意键继续」） */
  anyPressed: boolean;
}

export interface InputHandle {
  readonly state: InputState;
  /** 每帧末尾调用，清除边沿状态。 */
  update(): void;
  requestLock(): void;
  exitLock(): void;
  /** 为 false 时忽略游戏按键（标题界面、暂停等）。 */
  setEnabled(v: boolean): void;
  /** 模拟输入（自动化测试用）。 */
  setKey(code: string, down: boolean): void;
  press(code: string): void;
  dispose(): void;
}

const PREVENT = new Set(['Tab', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);

export function createInput(canvas: HTMLCanvasElement): InputHandle {
  const keys = new Set<string>();
  const pressed = new Set<string>();
  let mouseDX = 0;
  let mouseDY = 0;
  let wheel = 0;
  let attackHeld = false;
  let rightHeld = false;
  let locked = false;
  let anyPressed = false;
  /** 为 false 时忽略游戏按键（例如标题界面）。 */
  let enabled = true;

  const state: InputState = {
    moveX: 0,
    moveZ: 0,
    sprint: false,
    jumpHeld: false,
    jumpPressed: false,
    interactPressed: false,
    attackPressed: false,
    attackHeld: false,
    equipPressed: false,
    inventoryPressed: false,
    mapPressed: false,
    pausePressed: false,
    mouseDX: 0,
    mouseDY: 0,
    wheel: 0,
    pointerLocked: false,
    anyPressed: false,
  };

  function onKeyDown(e: KeyboardEvent): void {
    if (PREVENT.has(e.code)) e.preventDefault();
    if (e.repeat) return;
    anyPressed = true;
    if (!enabled) return;
    keys.add(e.code);
    pressed.add(e.code);
  }
  function onKeyUp(e: KeyboardEvent): void {
    keys.delete(e.code);
  }
  function onMouseMove(e: MouseEvent): void {
    if (locked || rightHeld) {
      mouseDX += e.movementX;
      mouseDY += e.movementY;
    }
  }
  function onMouseDown(e: MouseEvent): void {
    if (e.target !== canvas) return;
    anyPressed = true;
    if (!enabled) return;
    if (e.button === 0) {
      attackHeld = true;
      pressed.add('Mouse0');
    } else if (e.button === 2) {
      rightHeld = true;
    }
  }
  function onMouseUp(e: MouseEvent): void {
    if (e.button === 0) attackHeld = false;
    else if (e.button === 2) rightHeld = false;
  }
  function onWheel(e: WheelEvent): void {
    if (e.target !== canvas) return;
    wheel += Math.sign(e.deltaY);
  }
  function onLockChange(): void {
    locked = document.pointerLockElement === canvas;
    state.pointerLocked = locked;
  }
  function onBlur(): void {
    keys.clear();
    attackHeld = false;
    rightHeld = false;
  }
  function onContext(e: Event): void {
    e.preventDefault();
  }

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('mousemove', onMouseMove);
  window.addEventListener('mousedown', onMouseDown);
  window.addEventListener('mouseup', onMouseUp);
  window.addEventListener('wheel', onWheel, { passive: true });
  window.addEventListener('blur', onBlur);
  document.addEventListener('pointerlockchange', onLockChange);
  canvas.addEventListener('contextmenu', onContext);

  return {
    state,
    update() {
      const k = (c: string): boolean => keys.has(c);
      state.moveX = (k('KeyD') || k('ArrowRight') ? 1 : 0) - (k('KeyA') || k('ArrowLeft') ? 1 : 0);
      state.moveZ = (k('KeyW') || k('ArrowUp') ? 1 : 0) - (k('KeyS') || k('ArrowDown') ? 1 : 0);
      state.sprint = k('ShiftLeft') || k('ShiftRight');
      state.jumpHeld = k('Space');
      state.jumpPressed = pressed.has('Space');
      state.interactPressed = pressed.has('KeyE') || pressed.has('KeyF');
      state.attackPressed = pressed.has('Mouse0');
      state.attackHeld = attackHeld;
      state.equipPressed = pressed.has('KeyQ');
      state.inventoryPressed = pressed.has('Tab') || pressed.has('KeyI');
      state.mapPressed = pressed.has('KeyM');
      state.pausePressed = pressed.has('Escape') || pressed.has('KeyP');
      state.mouseDX = mouseDX;
      state.mouseDY = mouseDY;
      state.wheel = wheel;
      state.anyPressed = anyPressed;
      pressed.clear();
      mouseDX = 0;
      mouseDY = 0;
      wheel = 0;
      anyPressed = false;
    },
    requestLock() {
      if (document.pointerLockElement !== canvas && canvas.requestPointerLock) {
        try {
          const p = canvas.requestPointerLock() as unknown as Promise<void> | undefined;
          if (p && typeof p.catch === 'function') p.catch(() => undefined);
        } catch {
          /* 指针锁定失败时退回右键拖拽 */
        }
      }
    },
    exitLock() {
      if (document.pointerLockElement === canvas) document.exitPointerLock();
    },
    setEnabled(v: boolean) {
      enabled = v;
      if (!v) {
        keys.clear();
        attackHeld = false;
        rightHeld = false;
      }
    },
    setKey(code: string, down: boolean) {
      if (down) {
        if (!keys.has(code)) pressed.add(code);
        keys.add(code);
      } else {
        keys.delete(code);
      }
    },
    press(code: string) {
      pressed.add(code);
    },
    dispose() {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('wheel', onWheel);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('pointerlockchange', onLockChange);
      canvas.removeEventListener('contextmenu', onContext);
    },
  };
}
