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
  /** 本帧垂直滚动量，统一为 CSS 像素。 */
  wheel: number;
  pointerLocked: boolean;
  /** 任意键按下（用于「按任意键继续」） */
  anyPressed: boolean;
}

export interface InputHandle {
  readonly state: InputState;
  readonly needsLookHint: boolean;
  readonly hadLockOnBlur: boolean;
  /** 每帧末尾调用，清除边沿状态。 */
  update(): void;
  requestLock(): void;
  /** 为 false 时忽略游戏按键（标题界面、暂停等）。 */
  setEnabled(v: boolean): void;
  /** 模拟输入（自动化测试用）。 */
  setKey(code: string, down: boolean): void;
  press(code: string): void;
  dispose(): void;
}

const PREVENT = new Set(['Tab', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);

export function createInput(canvas: HTMLCanvasElement, onInputReset?: () => void): InputHandle {
  const keys = new Set<string>();
  const pressed = new Set<string>();
  let mouseDX = 0;
  let mouseDY = 0;
  let wheel = 0;
  let attackHeld = false;
  let attackClicks = 0;
  let dragOrigin: { x: number; y: number } | null = null;
  let capturedPointer: number | null = null;
  let usedDragLook = false;
  let wantsLock = false;
  let hadLockOnBlur = false;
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
    if (e.code === 'Escape') wantsLock = false;
    if (enabled && PREVENT.has(e.code)) e.preventDefault();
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
    if (!enabled) return;
    if (wantsLock && document.pointerLockElement === canvas) {
      mouseDX += e.movementX || 0;
      mouseDY += e.movementY || 0;
    } else if (dragOrigin) {
      if (!(e.buttons & 2)) {
        endDrag();
        return;
      }
      const dx = e.clientX - dragOrigin.x;
      const dy = e.clientY - dragOrigin.y;
      mouseDX += dx;
      mouseDY += dy;
      if (dx || dy) usedDragLook = true;
      dragOrigin.x = e.clientX;
      dragOrigin.y = e.clientY;
    }
  }
  function onPointerDown(e: PointerEvent): void {
    if (!enabled || e.pointerType !== 'mouse' || e.button !== 2 || document.pointerLockElement) return;
    // 让鼠标在拖出画布后仍能把移动和松开事件送回来。
    if (canvas.setPointerCapture) {
      try {
        canvas.setPointerCapture(e.pointerId);
        capturedPointer = e.pointerId;
      } catch {
        /* 鼠标已离开此文档时继续使用窗口的移动、松开事件。 */
      }
    }
  }
  function endDrag(): void {
    dragOrigin = null;
    if (capturedPointer !== null && canvas.hasPointerCapture(capturedPointer)) {
      canvas.releasePointerCapture(capturedPointer);
    }
    capturedPointer = null;
  }
  function onCaptureLost(e: PointerEvent): void {
    if (e.pointerId === capturedPointer) endDrag();
  }
  function onPointerCancel(e: PointerEvent): void {
    if (e.pointerType !== 'mouse') return;
    attackHeld = false;
    endDrag();
  }
  function onMouseDown(e: MouseEvent): void {
    if (e.target !== canvas) return;
    anyPressed = true;
    if (!enabled) return;
    if (e.button === 0) {
      attackHeld = true;
      attackClicks = Math.min(2, attackClicks + 1);
      requestLock();
    } else if (e.button === 2 && !document.pointerLockElement) {
      wantsLock = false;
      dragOrigin = { x: e.clientX, y: e.clientY };
    }
  }
  function onMouseUp(e: MouseEvent): void {
    if (e.button === 0) attackHeld = false;
    else if (e.button === 2) endDrag();
  }
  function onWheel(e: WheelEvent): void {
    if (!enabled || e.target !== canvas || e.ctrlKey) return;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? canvas.clientHeight : 1;
    // 触控板保留小幅滚动；单次翻页也只推进一小段镜头。
    wheel += Math.max(-160, Math.min(160, e.deltaY * unit));
  }
  function requestLock(): void {
    if (!enabled || document.hidden || !canvas.requestPointerLock) return;
    const owner = document.pointerLockElement;
    if (owner && (owner !== canvas || wantsLock)) return;
    if (!owner) state.pointerLocked = false;
    wantsLock = true;
    try {
      // 较早的 Safari 返回 void。申请被拒时仍可直接右键拖动，下次左键可重试。
      canvas.requestPointerLock()?.catch(() => {});
    } catch {
      /* 浏览器可能同步拒绝指针锁定。 */
    }
  }
  function onLockChange(): void {
    const ownsLock = document.pointerLockElement === canvas;
    if (ownsLock && !wantsLock) {
      // 申请未完成时已打开菜单、切出窗口或按 Esc。
      document.exitPointerLock();
    } else if (ownsLock) {
      endDrag();
      usedDragLook = false;
    } else if (state.pointerLocked) {
      wantsLock = false;
    }
    state.pointerLocked = ownsLock && wantsLock;
  }
  function resetInput(): void {
    wantsLock = false;
    usedDragLook = false;
    state.pointerLocked = false;
    if (document.pointerLockElement === canvas) document.exitPointerLock();
    keys.clear();
    pressed.clear();
    anyPressed = false;
    attackClicks = 0;
    attackHeld = false;
    endDrag();
    mouseDX = mouseDY = wheel = 0;
    onInputReset?.();
  }
  function onBlur(): void {
    hadLockOnBlur ||= wantsLock && document.pointerLockElement === canvas;
    resetInput();
  }
  function onFocus(): void {
    hadLockOnBlur = false;
  }
  function onContext(e: Event): void {
    e.preventDefault();
  }

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('mousemove', onMouseMove);
  window.addEventListener('mousedown', onMouseDown);
  window.addEventListener('mouseup', onMouseUp);
  window.addEventListener('pointercancel', onPointerCancel);
  window.addEventListener('wheel', onWheel, { passive: true });
  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', onFocus);
  document.addEventListener('pointerlockchange', onLockChange);
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('lostpointercapture', onCaptureLost);
  canvas.addEventListener('contextmenu', onContext);

  return {
    state,
    get needsLookHint() {
      return !state.pointerLocked && !usedDragLook;
    },
    get hadLockOnBlur() {
      return hadLockOnBlur;
    },
    update() {
      const k = (c: string): boolean => keys.has(c);
      state.moveX = (k('KeyD') || k('ArrowRight') ? 1 : 0) - (k('KeyA') || k('ArrowLeft') ? 1 : 0);
      state.moveZ = (k('KeyW') || k('ArrowUp') ? 1 : 0) - (k('KeyS') || k('ArrowDown') ? 1 : 0);
      state.sprint = k('ShiftLeft') || k('ShiftRight');
      state.jumpHeld = k('Space');
      state.jumpPressed = pressed.has('Space');
      state.interactPressed = pressed.has('KeyE') || pressed.has('KeyF');
      state.attackPressed = attackClicks > 0 || pressed.has('Mouse0');
      if (attackClicks > 0) attackClicks--;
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
    requestLock,
    setEnabled(v: boolean) {
      enabled = v;
      if (!v) {
        hadLockOnBlur = false;
        resetInput();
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
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('wheel', onWheel);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('pointerlockchange', onLockChange);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('lostpointercapture', onCaptureLost);
      canvas.removeEventListener('contextmenu', onContext);
    },
  };
}
