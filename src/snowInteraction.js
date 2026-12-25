import Clutter from 'gi://Clutter';
import Cairo from 'gi://cairo';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    GRAVITY,
    UPDATE_INTERVAL_MS,
    isWindowMaximized,
    isWindowActorDestroyed,
    shouldUseBackgroundLayer,
    getMonitorFloorY,
    keepBelowTopPanel,
    setChildAboveSiblingSafe,
    setChildBelowSiblingSafe,
} from './utils.js';

const SNOWBALL_GRAVITY = 1.15;
const BIG_BALL_GRAVITY = 1.85;
const THROW_SPEED_THRESHOLD = 4.5;
const MAX_THROW_SPEED = 46;
const ROLL_PACK_PER_PX = 0.095;
const MAX_SNOWBALLS = 24;
const MAX_SNOWMEN = 10;
const PARTICLE_POOL_SIZE = 36;
const SNAP_PREVIEW_DIST = 54;
const SNAP_DROP_DIST = 44;

function getScaleFactor(settings) {
    const gnomeletScale = settings ? settings.get_int('gnomelet-scale') : 64;
    return Math.max(0.75, Math.min(2.0, gnomeletScale / 64));
}

function getSmallBallRadius(settings) {
    return Math.round(9 * getScaleFactor(settings));
}

function getBigBallMinRadius(settings) {
    return Math.round(15 * getScaleFactor(settings));
}

function getMaxBallRadius(settings) {
    return Math.round(23 * getScaleFactor(settings));
}

function getMonitorForPoint(x, y) {
    const monitors = Main.layoutManager.monitors || [];
    const candidates = monitors.filter(m => x >= m.x && x < m.x + m.width);
    if (candidates.length === 0) return Main.layoutManager.primaryMonitor;
    if (candidates.length === 1) return candidates[0];
    candidates.sort((a, b) => a.y - b.y);
    return candidates.find(m => y < m.y + m.height) || candidates[candidates.length - 1];
}

function reparentActor(actor, targetParent, useChrome = false) {
    if (!actor || !targetParent) return;
    const currentParent = actor.get_parent();
    if (currentParent === targetParent) return;

    if (currentParent === Main.layoutManager.uiGroup) {
        Main.layoutManager.removeChrome(actor);
    } else if (currentParent) {
        currentParent.remove_child(actor);
    }

    if (useChrome && targetParent === Main.layoutManager.uiGroup) {
        Main.layoutManager.addChrome(actor);
    } else {
        targetParent.add_child(actor);
    }
}

function applySurfaceLayering(actor, landedWinEntry, landedOnDock, landedDockContainer, forceBackground, dockContainer, settings) {
    if (!actor) return null;

    if (landedWinEntry && !landedWinEntry.isDock &&
        landedWinEntry.actor && landedWinEntry.actor.get_parent() === global.window_group) {
        const reparented = actor.get_parent() !== global.window_group;
        reparentActor(actor, global.window_group, false);
        if (reparented) {
            setChildAboveSiblingSafe(global.window_group, actor, landedWinEntry.actor);
        }
        return landedWinEntry.actor;
    }

    if (forceBackground && Main.layoutManager._backgroundGroup) {
        reparentActor(actor, Main.layoutManager._backgroundGroup, false);
        return null;
    }

    reparentActor(actor, Main.layoutManager.uiGroup, true);
    keepBelowTopPanel(actor);

    const activeDock = landedDockContainer || dockContainer;
    if (activeDock &&
        actor.get_parent() === Main.layoutManager.uiGroup &&
        activeDock.get_parent() === Main.layoutManager.uiGroup) {
        const dockOrder = landedOnDock || (settings && settings.get_boolean('dock-z-order'));
        if (dockOrder) {
            setChildAboveSiblingSafe(Main.layoutManager.uiGroup, actor, activeDock);
        } else {
            setChildBelowSiblingSafe(Main.layoutManager.uiGroup, actor, activeDock);
        }
    }
    return null;
}

/**
 * Draws a shaded 3D-looking snow sphere with subtle snow texture and crisp icy outline.
 */
function drawSnowSphere(cr, cx, cy, r, isLarge = false) {
    const grad = new Cairo.RadialGradient(
        cx - r * 0.32, cy - r * 0.32, Math.max(1, r * 0.12),
        cx, cy, r
    );
    grad.addColorStopRGBA(0.0, 1.0, 1.0, 1.0, 0.99);
    grad.addColorStopRGBA(0.58, 0.93, 0.97, 1.0, 0.98);
    grad.addColorStopRGBA(0.88, 0.80, 0.89, 0.98, 0.97);
    grad.addColorStopRGBA(1.0, 0.70, 0.82, 0.95, 0.96);

    cr.arc(cx, cy, r, 0, Math.PI * 2);
    cr.setSource(grad);
    cr.fillPreserve();

    cr.setSourceRGBA(0.55, 0.71, 0.88, isLarge ? 0.92 : 0.85);
    cr.setLineWidth(isLarge ? 1.4 : 1.1);
    cr.stroke();

    // Specular highlight & packed-snow texture specks
    cr.setSourceRGBA(1.0, 1.0, 1.0, 0.75);
    cr.arc(cx - r * 0.32, cy - r * 0.34, Math.max(1.2, r * 0.18), 0, Math.PI * 2);
    cr.fill();

    if (r >= 10) {
        cr.setSourceRGBA(0.75, 0.86, 0.97, 0.5);
        cr.arc(cx + r * 0.25, cy + r * 0.15, Math.max(1.0, r * 0.1), 0, Math.PI * 2);
        cr.fill();
        cr.arc(cx - r * 0.12, cy + r * 0.36, Math.max(0.9, r * 0.08), 0, Math.PI * 2);
        cr.fill();
    }
}

/**
 * Shortest squared distance from point (px, py) to segment (x1, y1)-(x2, y2).
 */
function distSqPointToSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq <= 0.0001) {
        return (px - x1) * (px - x1) + (py - y1) * (py - y1);
    }
    const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
    const projX = x1 + t * dx;
    const projY = y1 + t * dy;
    return (px - projX) * (px - projX) + (py - projY) * (py - projY);
}

/**
 * Checks if segment (x1, y1)-(x2, y2) intersects an AABB expanded by pad.
 */
function segmentIntersectsExpandedRect(x1, y1, x2, y2, rx, ry, rw, rh, pad) {
    const minX = rx - pad;
    const maxX = rx + rw + pad;
    const minY = ry - pad;
    const maxY = ry + rh + pad;

    // Sample midpoint & endpoints, plus closest point to rect center for fast exactness
    const cx = rx + rw * 0.5;
    const cy = ry + rh * 0.5;
    const steps = 4;
    for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const px = x1 + (x2 - x1) * t;
        const py = y1 + (y2 - y1) * t;
        if (px >= minX && px <= maxX && py >= minY && py <= maxY) {
            return true;
        }
    }

    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq > 0.0001) {
        const t = Math.max(0, Math.min(1, ((cx - x1) * dx + (cy - y1) * dy) / lenSq));
        const px = x1 + t * dx;
        const py = y1 + t * dy;
        if (px >= minX && px <= maxX && py >= minY && py <= maxY) {
            return true;
        }
    }
    return false;
}

/**
 * Lightweight pooled snow-splash particles for impacts, packing, and snowman completion.
 */
class SnowParticlePool {
    constructor() {
        this._particles = [];
        this._container = new Clutter.Actor({
            reactive: false,
            visible: true,
            x: 0,
            y: 0,
        });
        this._container._gnomeletsOwned = true;
        Main.layoutManager.addChrome(this._container);
        keepBelowTopPanel(this._container);

        for (let i = 0; i < PARTICLE_POOL_SIZE; i++) {
            const size = 4 + (i % 4) * 1.5;
            const actor = new St.Widget({
                reactive: false,
                visible: false,
                width: size,
                height: size,
                style: `background-color: rgba(242, 249, 255, 0.95); border: 1px solid rgba(155, 195, 232, 0.7); border-radius: 999px;`,
            });
            actor._gnomeletsOwned = true;
            this._container.add_child(actor);
            this._particles.push({
                actor,
                active: false,
                x: 0,
                y: 0,
                vx: 0,
                vy: 0,
                life: 0,
                maxLife: 1,
                size,
            });
        }
    }

    get hasActive() {
        for (let i = 0; i < this._particles.length; i++) {
            if (this._particles[i].active) return true;
        }
        return false;
    }

    burst(x, y, count = 10, speedScale = 1.0) {
        let spawned = 0;
        for (let i = 0; i < this._particles.length && spawned < count; i++) {
            const p = this._particles[i];
            if (p.active) continue;

            const angle = (Math.PI * 2 * spawned) / count + (Math.random() - 0.5) * 0.6;
            const spd = (2.2 + Math.random() * 5.2) * speedScale;
            p.active = true;
            p.x = x - p.size * 0.5;
            p.y = y - p.size * 0.5;
            p.vx = Math.cos(angle) * spd;
            p.vy = Math.sin(angle) * spd - 2.2 * speedScale;
            p.maxLife = 10 + Math.floor(Math.random() * 8);
            p.life = p.maxLife;
            p.actor.opacity = 255;
            p.actor.set_scale(1, 1);
            p.actor.set_translation(Math.round(p.x), Math.round(p.y), 0);
            p.actor.visible = true;
            spawned++;
        }
    }

    update(forceBackground) {
        if (!this._container) return;

        if (forceBackground && Main.layoutManager._backgroundGroup) {
            if (this._container.get_parent() !== Main.layoutManager._backgroundGroup) {
                reparentActor(this._container, Main.layoutManager._backgroundGroup, false);
            }
        } else {
            if (this._container.get_parent() !== Main.layoutManager.uiGroup) {
                reparentActor(this._container, Main.layoutManager.uiGroup, true);
            }
            keepBelowTopPanel(this._container);
        }

        for (let i = 0; i < this._particles.length; i++) {
            const p = this._particles[i];
            if (!p.active) continue;

            p.vy += 0.45;
            p.vx *= 0.94;
            p.x += p.vx;
            p.y += p.vy;
            p.life--;

            if (p.life <= 0) {
                p.active = false;
                p.actor.visible = false;
            } else {
                const t = p.life / p.maxLife;
                p.actor.opacity = Math.max(0, Math.round(255 * t));
                p.actor.set_translation(Math.round(p.x), Math.round(p.y), 0);
            }
        }
    }

    destroy() {
        for (const p of this._particles) {
            if (p.actor) p.actor.destroy();
        }
        this._particles = [];
        if (this._container) {
            const parent = this._container.get_parent();
            if (parent === Main.layoutManager.uiGroup) {
                Main.layoutManager.removeChrome(this._container);
            } else if (parent) {
                parent.remove_child(this._container);
            }
            this._container.destroy();
            this._container = null;
        }
    }
}

/**
 * Shared Meta.Window anchoring helper for resting snowballs and snowmen so
 * they track window moves/resizes at native compositor FPS and detach cleanly
 * when minimized, maximized, or closed.
 */
class SurfaceWindowAnchor {
    constructor(onSync, onRelease) {
        this._onSync = onSync;
        this._onRelease = onRelease;
        this.metaWindow = null;
        this.windowActor = null;
        this.offsetX = 0;
        this._posId = 0;
        this._sizeId = 0;
        this._unmanageId = 0;
        this._minId = 0;
    }

    attach(metaWin, offsetX, winActor) {
        this.detach();
        this.metaWindow = metaWin;
        this.windowActor = winActor || null;
        this.offsetX = offsetX;
        if (!metaWin) return;

        this._posId = metaWin.connect('position-changed', () => this._onSync());
        this._sizeId = metaWin.connect('size-changed', () => this._onSync());
        this._unmanageId = metaWin.connect('unmanaging', () => this._onRelease());
        this._minId = metaWin.connect('notify::minimized', () => {
            if (this.metaWindow && this.metaWindow.minimized) {
                this._onRelease();
            }
        });
    }

    detach() {
        if (this.metaWindow) {
            if (this._posId) { this.metaWindow.disconnect(this._posId); this._posId = 0; }
            if (this._sizeId) { this.metaWindow.disconnect(this._sizeId); this._sizeId = 0; }
            if (this._unmanageId) { this.metaWindow.disconnect(this._unmanageId); this._unmanageId = 0; }
            if (this._minId) { this.metaWindow.disconnect(this._minId); this._minId = 0; }
        }
        this.metaWindow = null;
        this.windowActor = null;
    }

    isValid() {
        return !!(this.metaWindow &&
            !this.metaWindow.minimized &&
            !isWindowMaximized(this.metaWindow) &&
            !isWindowActorDestroyed(this.windowActor));
    }
}

/**
 * Interactive snowball: starts small (throwable at Santas) and can be rolled
 * across snow or merged with other snowballs to form a large ball for snowmen.
 */
class Snowball {
    constructor(x, y, radius, settings, callbacks) {
        this._settings = settings;
        this._callbacks = callbacks;

        this.centerX = x;
        this.centerY = y;
        this.radius = radius;
        this._drawnRadius = radius;
        this.vx = 0;
        this.vy = 0;
        this.state = 'HELD'; // 'HELD' | 'FLYING' | 'RESTING'
        this.expired = false;

        this._popTicks = 0;
        this._wasLarge = this.isLarge;

        this._anchor = new SurfaceWindowAnchor(
            () => this._syncAnchorImmediate(),
            () => this._releaseFromWindow()
        );
        this._landedOnDock = false;
        this._landedDockContainer = null;

        this._pad = 5;
        const size = Math.ceil((this.radius + this._pad) * 2);

        this.actor = new St.Widget({
            visible: true,
            reactive: false,
            width: size,
            height: size,
            layout_manager: new Clutter.BinLayout(),
        });
        this.actor._gnomeletsOwned = true;
        this.actor.set_pivot_point(0.5, 0.5);

        this._drawingArea = new St.DrawingArea({
            reactive: false,
            visible: true,
            width: size,
            height: size,
        });
        this.actor.add_child(this._drawingArea);

        this._repaintId = this._drawingArea.connect('repaint', area => this._onRepaint(area));
        this._pressId = this.actor.connect('button-press-event', (_a, event) => this._onButtonPress(event));

        Main.layoutManager.addChrome(this.actor);
        this._syncActorPosition();
        this._drawingArea.queue_repaint();
    }

    get isLarge() {
        return this.radius >= getBigBallMinRadius(this._settings);
    }

    get anchorWindowActor() {
        return this._anchor.windowActor;
    }

    get feetY() {
        return this.centerY + this.radius;
    }

    setState(newState) {
        this.state = newState;
        if (this.actor) {
            this.actor.reactive = (newState === 'RESTING' || newState === 'FLYING');
        }
    }

    setRadius(newRadius) {
        const maxR = getMaxBallRadius(this._settings);
        const clamped = Math.max(6, Math.min(maxR, newRadius));
        if (Math.abs(clamped - this.radius) < 0.05) return false;

        this.radius = clamped;
        const nowLarge = this.isLarge;
        const becameLarge = nowLarge && !this._wasLarge;
        if (becameLarge) {
            this._wasLarge = true;
            this._popTicks = 8;
            if (this._callbacks.onBecameLarge) {
                this._callbacks.onBecameLarge(this);
            }
        }

        if (Math.abs(this.radius - this._drawnRadius) >= 0.7 || becameLarge) {
            this._drawnRadius = this.radius;
            const size = Math.ceil((this.radius + this._pad) * 2);
            this.actor.set_size(size, size);
            this._drawingArea.set_size(size, size);
            this._drawingArea.queue_repaint();
            this._syncActorPosition();
        }
        return true;
    }

    updateScale() {
        const maxR = getMaxBallRadius(this._settings);
        if (this.radius > maxR) this.setRadius(maxR);
        this._wasLarge = this.isLarge;
        this._drawingArea.queue_repaint();
    }

    _syncActorPosition() {
        if (!this.actor) return;
        const half = Math.ceil(this.radius + this._pad);
        this.actor.set_position(Math.floor(this.centerX - half), Math.floor(this.centerY - half));
    }

    _onButtonPress(event) {
        if (this.expired || this.state === 'HELD') return Clutter.EVENT_PROPAGATE;
        const button = event.get_button();
        if (button === Clutter.BUTTON_PRIMARY && this._callbacks.onPickUp) {
            this._callbacks.onPickUp(this, event);
            return Clutter.EVENT_STOP;
        }
        if (button === Clutter.BUTTON_SECONDARY && this._callbacks.onDissolve) {
            this._callbacks.onDissolve(this);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _onRepaint(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        const cx = w * 0.5;
        const cy = h * 0.5;

        // Subtle contact shadow when resting on a surface
        if (this.state === 'RESTING') {
            cr.save();
            cr.translate(cx, cy + this.radius * 0.85);
            cr.scale(1.0, 0.3);
            cr.arc(0, 0, this.radius * 0.88, 0, Math.PI * 2);
            cr.setSourceRGBA(0.08, 0.14, 0.24, 0.24);
            cr.fill();
            cr.restore();
        }

        drawSnowSphere(cr, cx, cy, this.radius, this.isLarge);
        cr.$dispose();
    }

    _attachAnchorWindow(metaWin, offsetX, winActor) {
        this._anchor.attach(metaWin, offsetX, winActor);
    }

    _releaseFromWindow() {
        this._anchor.detach();
        if (this.state === 'RESTING') {
            this.setState('FLYING');
            this.vx = 0;
            this.vy = 0;
        }
    }

    _detachAnchorWindow() {
        this._anchor.detach();
    }

    _syncAnchorImmediate() {
        if (this.expired || !this.actor || !this._anchor.metaWindow || this.state !== 'RESTING') return;
        if (!this._anchor.isValid()) {
            this._releaseFromWindow();
            return;
        }
        const r = this._anchor.metaWindow.get_frame_rect();
        if (r.width <= 0 || r.height <= 0) return;

        const minOff = this.radius;
        const maxOff = Math.max(minOff, r.width - this.radius);
        this._anchor.offsetX = Math.max(minOff, Math.min(maxOff, this._anchor.offsetX));
        this.centerX = r.x + this._anchor.offsetX;
        this.centerY = r.y - this.radius + 1;
        this._syncActorPosition();
    }

    update(windows, forceBackground, dockContainer, floorYByMonitor, gnomelets, snowCaps) {
        if (this.expired || !this.actor) return;

        if (this._popTicks > 0) {
            this._popTicks--;
            const p = 1 - this._popTicks / 8;
            const s = p < 0.6 ? 1 + (p / 0.6) * 0.22 : 1.22 - ((p - 0.6) / 0.4) * 0.22;
            this.actor.set_scale(s, s);
        } else if (this.actor.scale_x !== 1 || this.actor.scale_y !== 1) {
            this.actor.set_scale(1, 1);
        }

        if (this.state === 'HELD') {
            reparentActor(this.actor, Main.layoutManager.uiGroup, true);
            Main.layoutManager.uiGroup.set_child_above_sibling(this.actor, null);
            this._syncActorPosition();
            return;
        }

        let landedWinEntry = null;

        if (this.state === 'RESTING' && this._anchor.metaWindow) {
            landedWinEntry = windows.find(w => !w.isDock && w.metaWindow === this._anchor.metaWindow) || null;
            if (landedWinEntry) {
                const r = landedWinEntry.rect;
                const minOff = this.radius;
                const maxOff = Math.max(minOff, r.width - this.radius);
                this._anchor.offsetX = Math.max(minOff, Math.min(maxOff, this._anchor.offsetX));
                this.centerX = r.x + this._anchor.offsetX;
                this.centerY = r.y - this.radius + 1;
                this._anchor.windowActor = applySurfaceLayering(
                    this.actor, landedWinEntry, false, null, forceBackground, dockContainer, this._settings
                );
                this._syncActorPosition();
                return;
            }
            this._releaseFromWindow();
        }

        if (this.state === 'RESTING') {
            // Re-verify dock or floor underneath
            const monitor = getMonitorForPoint(this.centerX, this.centerY);
            const floorY = getMonitorFloorY(monitor, floorYByMonitor);
            let stillSupported = false;

            if (this._landedOnDock) {
                for (let i = windows.length - 1; i >= 0; i--) {
                    const win = windows[i];
                    if (!win.isDock) continue;
                    const r = win.rect;
                    if (this.centerX >= r.x && this.centerX <= r.x + r.width &&
                        Math.abs((this.centerY + this.radius) - r.y) <= 14) {
                        this.centerY = r.y - this.radius + 1;
                        this._landedDockContainer = win.dockContainer || dockContainer;
                        stillSupported = true;
                        break;
                    }
                }
            } else if (Math.abs((this.centerY + this.radius) - floorY) <= 14) {
                this.centerY = floorY - this.radius + 1;
                stillSupported = true;
            }

            if (!stillSupported) {
                this._landedOnDock = false;
                this._landedDockContainer = null;
                this.setState('FLYING');
            } else {
                this._anchor.windowActor = applySurfaceLayering(
                    this.actor, null, this._landedOnDock, this._landedDockContainer, forceBackground, dockContainer, this._settings
                );
                this._syncActorPosition();
                return;
            }
        }

        // --- FLYING / FALLING PHYSICS ---
        const prevX = this.centerX;
        const prevY = this.centerY;
        const prevBottom = prevY + this.radius;

        const grav = this.isLarge ? BIG_BALL_GRAVITY : SNOWBALL_GRAVITY;
        this.vy = Math.min(34, this.vy + grav);
        this.vx *= 0.99;
        this.centerX += this.vx;
        this.centerY += this.vy;

        // Check swept collision against Gnomelets (especially climbing Santas!)
        const speed = Math.hypot(this.vx, this.vy);
        if (speed >= 2.5 && gnomelets && gnomelets.length > 0) {
            for (let i = 0; i < gnomelets.length; i++) {
                const g = gnomelets[i];
                if (!g || !g.actor || g._state === 'DRAGGING') continue;

                const hit = segmentIntersectsExpandedRect(
                    prevX, prevY, this.centerX, this.centerY,
                    g._x, g._y, g._displayW, g._displayH,
                    this.radius * 0.85
                );
                if (hit) {
                    if (this._callbacks.onHitGnomelet) {
                        this._callbacks.onHitGnomelet(g, this);
                    }
                    if (!this.isLarge) {
                        this.expired = true;
                        return;
                    }
                    // Heavy big ball bounces off after knocking Santa!
                    this.vx = -this.vx * 0.35;
                    this.vy = -4;
                    break;
                }
            }
        }

        // Bounce horizontally off screen edges only for heavy/slow balls; small fast balls fly off
        const stageW = global.stage.width;
        const stageH = global.stage.height;
        if (this.centerX < -80 || this.centerX > stageW + 80 || this.centerY > stageH + 80) {
            this.expired = true;
            return;
        }

        const monitor = getMonitorForPoint(this.centerX, this.centerY);
        const floorY = getMonitorFloorY(monitor, floorYByMonitor);
        const ceilingY = monitor ? monitor.y : 0;

        if (this.centerY - this.radius < ceilingY && this.vy < 0) {
            this.centerY = ceilingY + this.radius;
            this.vy *= -0.35;
        }

        // Check surface landing (only while descending)
        const currBottom = this.centerY + this.radius;
        let hitSurface = false;

        if (this.vy >= 0) {
            const maxStep = Math.max(26, this.vy + 6);
            for (let i = windows.length - 1; i >= 0; i--) {
                const win = windows[i];
                const r = win.rect;
                if (win.isDock && r.y >= floorY) continue;

                const margin = win.isDock ? 2 : Math.min(10, r.width * 0.12);
                const inX = (this.centerX >= r.x + margin) && (this.centerX <= r.x + r.width - margin);
                const inY = (currBottom >= r.y) && (prevBottom <= r.y + maxStep);

                if (inX && inY && (r.y - this.radius * 2 >= ceilingY - 8)) {
                    // Check fast small-snowball splatter!
                    if (!this.isLarge && speed > 10.5) {
                        this._splatterOnSurface(win, snowCaps);
                        this.expired = true;
                        return;
                    }

                    this.centerY = r.y - this.radius + 1;
                    this.vx = 0;
                    this.vy = 0;
                    this.setState('RESTING');
                    hitSurface = true;
                    landedWinEntry = win;

                    if (!win.isDock && win.metaWindow) {
                        this._attachAnchorWindow(win.metaWindow, this.centerX - r.x, win.actor);
                        this._landedOnDock = false;
                        this._landedDockContainer = null;
                    } else {
                        this._detachAnchorWindow();
                        this._landedOnDock = !!win.isDock;
                        this._landedDockContainer = win.dockContainer || dockContainer || null;
                    }
                    break;
                }
            }

            if (!hitSurface && currBottom >= floorY) {
                if (!this.isLarge && speed > 10.5) {
                    this._splatterOnSurface({ isFloor: true, monitorIndex: monitor?.index ?? 0, rect: { x: monitor?.x ?? 0 } }, snowCaps);
                    this.expired = true;
                    return;
                }

                this._detachAnchorWindow();
                this._landedOnDock = false;
                this._landedDockContainer = null;
                this.centerY = floorY - this.radius + 1;
                this.vx = 0;
                this.vy = 0;
                this.setState('RESTING');
                hitSurface = true;
            }
        }

        if (hitSurface) {
            this._drawingArea.queue_repaint();
        }

        if (this.state === 'RESTING') {
            this._anchor.windowActor = applySurfaceLayering(
                this.actor, landedWinEntry, this._landedOnDock, this._landedDockContainer,
                forceBackground, dockContainer, this._settings
            );
        } else {
            this._anchor.windowActor = null;
            if (forceBackground && Main.layoutManager._backgroundGroup) {
                reparentActor(this.actor, Main.layoutManager._backgroundGroup, false);
            } else {
                reparentActor(this.actor, Main.layoutManager.uiGroup, true);
                keepBelowTopPanel(this.actor);
            }
        }

        this._syncActorPosition();
    }

    _splatterOnSurface(surfaceEntry, snowCaps) {
        if (this._callbacks.onSplash) {
            this._callbacks.onSplash(this.centerX, this.centerY, 10, 0.8);
        }
        if (!snowCaps) return;
        for (const cap of snowCaps) {
            const match = surfaceEntry.isFloor
                ? (cap.isFloor && this.centerX >= cap.lastX && this.centerX <= cap.lastX + cap.width)
                : (surfaceEntry.isDock ? (cap.isDock && cap.windowActor === surfaceEntry.actor) : (!cap.isDock && !cap.isFloor && cap.metaWindow === surfaceEntry.metaWindow));
            if (match) {
                cap.deposit(this.centerX - cap.lastX, 2.2);
                cap.flushRepaint();
                break;
            }
        }
    }

    destroy() {
        this._detachAnchorWindow();
        if (this._drawingArea) {
            if (this._repaintId) {
                this._drawingArea.disconnect(this._repaintId);
                this._repaintId = 0;
            }
            this._drawingArea.destroy();
            this._drawingArea = null;
        }
        if (this.actor) {
            if (this._pressId) {
                this.actor.disconnect(this._pressId);
                this._pressId = 0;
            }
            const p = this.actor.get_parent();
            if (p === Main.layoutManager.uiGroup) {
                Main.layoutManager.removeChrome(this.actor);
            } else if (p) {
                p.remove_child(this.actor);
            }
            this.actor.destroy();
            this.actor = null;
        }
        this._callbacks = null;
        this._settings = null;
    }
}

/**
 * Stack of 2 (in-progress) or 3 (completed & decorated!) big snowballs forming a Snowman.
 */
class Snowman {
    constructor(centerX, feetY, initialRadii, settings, callbacks) {
        this._settings = settings;
        this._callbacks = callbacks;

        this.centerX = centerX;
        this.feetY = feetY;
        this.balls = []; // [{ radius }] from bottom (0) to top
        this._layout = []; // [{ cx, cy, r }] relative to drawing area
        this._displayW = 60;
        this._displayH = 60;
        this._hatHeadroom = 24;

        this.state = 'RESTING'; // 'RESTING' | 'FALLING' | 'HELD'
        this.vx = 0;
        this.vy = 0;
        this.expired = false;
        this._popTicks = 8;

        this._anchor = new SurfaceWindowAnchor(
            () => this._syncAnchorImmediate(),
            () => this._releaseFromWindow()
        );
        this._landedOnDock = false;
        this._landedDockContainer = null;

        this.actor = new St.Widget({
            visible: true,
            reactive: true,
            layout_manager: new Clutter.BinLayout(),
        });
        this.actor._gnomeletsOwned = true;
        this.actor.set_pivot_point(0.5, 1.0);

        this._drawingArea = new St.DrawingArea({
            reactive: false,
            visible: true,
        });
        this.actor.add_child(this._drawingArea);

        this._repaintId = this._drawingArea.connect('repaint', area => this._onRepaint(area));
        this._pressId = this.actor.connect('button-press-event', (_a, event) => this._onButtonPress(event));

        Main.layoutManager.addChrome(this.actor);

        for (const r of initialRadii) {
            this._pushBallRadius(r);
        }
        this._recomputeLayout();
        this._syncActorPosition();
        this._drawingArea.queue_repaint();
    }

    get isComplete() {
        return this.balls.length >= 3;
    }

    get anchorWindowActor() {
        return this._anchor.windowActor;
    }

    get displayW() {
        return this._displayW;
    }

    get displayH() {
        return this._displayH;
    }

    _pushBallRadius(rawRadius) {
        const minBig = getBigBallMinRadius(this._settings);
        let r = Math.max(minBig * 0.85, rawRadius);
        if (this.balls.length > 0) {
            const prevR = this.balls[this.balls.length - 1].radius;
            // Ensure classic snowman silhouette where upper balls sit neatly on lower ones
            r = Math.min(r, Math.max(minBig * 0.78, prevR * 0.88));
        }
        this.balls.push({ radius: r });
    }

    addBall(radius) {
        if (this.isComplete) return false;
        this._pushBallRadius(radius);
        this._popTicks = 10;
        this._recomputeLayout();
        this._syncActorPosition();
        this._drawingArea.queue_repaint();
        return true;
    }

    /**
     * Returns stage coordinates where the next big ball should snap on top of this stack.
     */
    getNextSnapPoint(incomingRadius) {
        if (this.isComplete || this._layout.length === 0) return null;
        const top = this._layout[this._layout.length - 1];
        const minBig = getBigBallMinRadius(this._settings);
        const nextR = Math.min(incomingRadius, Math.max(minBig * 0.78, top.r * 0.88));
        const topStageY = this.feetY - this._displayH + top.cy;
        const nextCenterY = topStageY - (top.r + nextR) * 0.76;
        return { x: this.centerX, y: nextCenterY, radius: nextR };
    }

    _recomputeLayout() {
        const scale = getScaleFactor(this._settings);
        this._hatHeadroom = this.isComplete ? Math.round(24 * scale) : 8;
        const armPad = this.isComplete ? Math.round(16 * scale) : 8;

        const maxR = this.balls.reduce((acc, b) => Math.max(acc, b.radius), 15);
        this._displayW = Math.ceil(maxR * 2 + armPad * 2);

        // Compute Y offsets from bottom upward
        let totalHeightFromBottom = 0;
        const centersFromBottom = [];
        for (let i = 0; i < this.balls.length; i++) {
            const r = this.balls[i].radius;
            if (i === 0) {
                centersFromBottom.push(r + 3);
                totalHeightFromBottom = r * 2 + 3;
            } else {
                const prevR = this.balls[i - 1].radius;
                const prevC = centersFromBottom[i - 1];
                const step = (prevR + r) * 0.76;
                const cyFromBottom = prevC + step;
                centersFromBottom.push(cyFromBottom);
                totalHeightFromBottom = Math.max(totalHeightFromBottom, cyFromBottom + r);
            }
        }

        this._displayH = Math.ceil(totalHeightFromBottom + this._hatHeadroom);
        const cx = this._displayW * 0.5;
        this._layout = this.balls.map((b, idx) => ({
            cx,
            cy: this._displayH - centersFromBottom[idx],
            r: b.radius,
        }));

        this.actor.set_size(this._displayW, this._displayH);
        this._drawingArea.set_size(this._displayW, this._displayH);
    }

    updateScale() {
        this._recomputeLayout();
        this._syncActorPosition();
        this._drawingArea.queue_repaint();
    }

    _syncActorPosition() {
        if (!this.actor) return;
        this.actor.set_position(
            Math.floor(this.centerX - this._displayW * 0.5),
            Math.floor(this.feetY - this._displayH)
        );
    }

    setState(newState) {
        this.state = newState;
        if (this.actor) {
            this.actor.reactive = (newState !== 'HELD');
        }
    }

    _onButtonPress(event) {
        if (this.expired || this.state === 'HELD') return Clutter.EVENT_PROPAGATE;
        const button = event.get_button();
        if (button === Clutter.BUTTON_PRIMARY && this._callbacks.onPickUp) {
            this._callbacks.onPickUp(this, event);
            return Clutter.EVENT_STOP;
        }
        if (button === Clutter.BUTTON_SECONDARY && this._callbacks.onDissolve) {
            this._callbacks.onDissolve(this);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _onRepaint(area) {
        const cr = area.get_context();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        if (this._layout.length === 0) {
            cr.$dispose();
            return;
        }

        const bottom = this._layout[0];

        // Ground shadow
        cr.save();
        cr.translate(bottom.cx, this._displayH - 2);
        cr.scale(1.0, 0.28);
        cr.arc(0, 0, bottom.r * 1.05, 0, Math.PI * 2);
        cr.setSourceRGBA(0.08, 0.14, 0.24, 0.26);
        cr.fill();
        cr.restore();

        // Twig arms behind middle/body ball when complete
        if (this.isComplete && this._layout.length >= 2) {
            const mid = this._layout[1];
            this._drawTwigArms(cr, mid);
        }

        // Draw snowballs from bottom to top
        for (let i = 0; i < this._layout.length; i++) {
            const b = this._layout[i];
            drawSnowSphere(cr, b.cx, b.cy, b.r, true);

            // Soft contact shadow cast onto lower ball
            if (i + 1 < this._layout.length) {
                const upper = this._layout[i + 1];
                cr.save();
                cr.arc(b.cx, b.cy, b.r, 0, Math.PI * 2);
                cr.clip();
                cr.translate(upper.cx, upper.cy + upper.r * 0.72);
                cr.scale(1.0, 0.38);
                cr.arc(0, 0, upper.r * 0.92, 0, Math.PI * 2);
                cr.setSourceRGBA(0.58, 0.72, 0.88, 0.32);
                cr.fill();
                cr.restore();
            }
        }

        // Decorate completed 3-ball snowman!
        if (this.isComplete && this._layout.length >= 3) {
            const mid = this._layout[1];
            const head = this._layout[2];
            this._drawButtons(cr, mid);
            this._drawScarf(cr, mid, head);
            this._drawFace(cr, head);
            this._drawTopHat(cr, head);
        }

        cr.$dispose();
    }

    _drawTwigArms(cr, mid) {
        const armY = mid.cy - mid.r * 0.1;
        const armLen = mid.r * 1.15;
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setSourceRGBA(0.42, 0.27, 0.14, 0.95);
        cr.setLineWidth(Math.max(2.0, mid.r * 0.13));

        // Left arm
        const lx1 = mid.cx - mid.r * 0.82;
        const lx2 = lx1 - armLen * 0.75;
        const ly2 = armY - armLen * 0.45;
        cr.moveTo(lx1, armY);
        cr.lineTo(lx2, ly2);
        cr.stroke();
        cr.setLineWidth(Math.max(1.4, mid.r * 0.09));
        cr.moveTo(lx2 + armLen * 0.22, ly2 + armLen * 0.13);
        cr.lineTo(lx2 + armLen * 0.1, ly2 - armLen * 0.18);
        cr.stroke();

        // Right arm
        cr.setLineWidth(Math.max(2.0, mid.r * 0.13));
        const rx1 = mid.cx + mid.r * 0.82;
        const rx2 = rx1 + armLen * 0.75;
        const ry2 = armY - armLen * 0.45;
        cr.moveTo(rx1, armY);
        cr.lineTo(rx2, ry2);
        cr.stroke();
        cr.setLineWidth(Math.max(1.4, mid.r * 0.09));
        cr.moveTo(rx2 - armLen * 0.22, ry2 + armLen * 0.13);
        cr.lineTo(rx2 - armLen * 0.1, ry2 - armLen * 0.18);
        cr.stroke();
    }

    _drawButtons(cr, mid) {
        const btnR = Math.max(1.6, mid.r * 0.11);
        cr.setSourceRGBA(0.16, 0.18, 0.22, 0.95);
        for (const dy of [-0.32, 0.04, 0.4]) {
            cr.arc(mid.cx, mid.cy + mid.r * dy, btnR, 0, Math.PI * 2);
            cr.fill();
        }
    }

    _drawScarf(cr, mid, head) {
        const neckY = (mid.cy - mid.r * 0.78 + head.cy + head.r * 0.72) * 0.5;
        const scarfW = head.r * 1.9;
        const scarfH = Math.max(4.5, head.r * 0.36);

        // Hanging tails
        cr.save();
        cr.setSourceRGBA(0.84, 0.15, 0.16, 0.98);
        cr.moveTo(head.cx + head.r * 0.28, neckY);
        cr.lineTo(head.cx + head.r * 0.68, neckY + scarfH * 2.5);
        cr.lineTo(head.cx + head.r * 0.36, neckY + scarfH * 2.7);
        cr.lineTo(head.cx + head.r * 0.05, neckY + scarfH * 0.3);
        cr.closePath();
        cr.fill();

        // Gold stripe on tail
        cr.setSourceRGBA(0.98, 0.78, 0.25, 0.95);
        cr.setLineWidth(Math.max(1.3, scarfH * 0.25));
        cr.moveTo(head.cx + head.r * 0.26, neckY + scarfH * 1.9);
        cr.lineTo(head.cx + head.r * 0.58, neckY + scarfH * 1.8);
        cr.stroke();

        // Neck band
        const x = head.cx - scarfW * 0.5;
        const y = neckY - scarfH * 0.5;
        const rad = scarfH * 0.45;
        cr.newSubPath();
        cr.arc(x + scarfW - rad, y + rad, rad, -Math.PI / 2, 0);
        cr.arc(x + scarfW - rad, y + scarfH - rad, rad, 0, Math.PI / 2);
        cr.arc(x + rad, y + scarfH - rad, rad, Math.PI / 2, Math.PI);
        cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
        cr.closePath();
        cr.setSourceRGBA(0.86, 0.16, 0.17, 0.98);
        cr.fillPreserve();
        cr.setSourceRGBA(0.55, 0.08, 0.10, 0.75);
        cr.setLineWidth(0.9);
        cr.stroke();
        cr.restore();
    }

    _drawFace(cr, head) {
        const eyeR = Math.max(1.4, head.r * 0.11);
        const eyeY = head.cy - head.r * 0.24;
        const eyeDX = head.r * 0.32;

        // Coal eyes
        cr.setSourceRGBA(0.14, 0.16, 0.20, 0.98);
        cr.arc(head.cx - eyeDX, eyeY, eyeR, 0, Math.PI * 2);
        cr.fill();
        cr.arc(head.cx + eyeDX, eyeY, eyeR, 0, Math.PI * 2);
        cr.fill();

        // Tiny eye shine
        cr.setSourceRGBA(1, 1, 1, 0.85);
        cr.arc(head.cx - eyeDX - eyeR * 0.25, eyeY - eyeR * 0.25, Math.max(0.6, eyeR * 0.35), 0, Math.PI * 2);
        cr.fill();
        cr.arc(head.cx + eyeDX - eyeR * 0.25, eyeY - eyeR * 0.25, Math.max(0.6, eyeR * 0.35), 0, Math.PI * 2);
        cr.fill();

        // Smile dots
        const smileR = Math.max(1.0, head.r * 0.075);
        cr.setSourceRGBA(0.16, 0.18, 0.22, 0.92);
        for (let i = -2; i <= 2; i++) {
            const angle = i * 0.32;
            const sx = head.cx + Math.sin(angle) * head.r * 0.42;
            const sy = head.cy + head.r * 0.18 + Math.cos(angle) * head.r * 0.16;
            cr.arc(sx, sy, smileR, 0, Math.PI * 2);
            cr.fill();
        }

        // Carrot nose
        const noseY = head.cy - head.r * 0.02;
        const noseLen = head.r * 0.72;
        const noseBase = Math.max(2.2, head.r * 0.18);
        cr.moveTo(head.cx, noseY - noseBase);
        cr.lineTo(head.cx + noseLen, noseY + noseBase * 0.15);
        cr.lineTo(head.cx, noseY + noseBase);
        cr.closePath();
        cr.setSourceRGBA(0.96, 0.48, 0.04, 0.99);
        cr.fillPreserve();
        cr.setSourceRGBA(0.72, 0.28, 0.02, 0.8);
        cr.setLineWidth(0.8);
        cr.stroke();
    }

    _drawTopHat(cr, head) {
        const brimW = head.r * 1.95;
        const brimH = Math.max(3.2, head.r * 0.24);
        const crownW = head.r * 1.25;
        const crownH = Math.max(8, head.r * 0.92);
        const bandH = Math.max(2.4, crownH * 0.25);

        cr.save();
        cr.translate(head.cx, head.cy - head.r * 0.78);
        cr.rotate(-0.08);

        // Hat crown
        cr.rectangle(-crownW * 0.5, -crownH, crownW, crownH);
        cr.setSourceRGBA(0.15, 0.17, 0.21, 0.98);
        cr.fill();

        // Red ribbon band
        cr.rectangle(-crownW * 0.5, -bandH - 1, crownW, bandH);
        cr.setSourceRGBA(0.84, 0.16, 0.18, 0.98);
        cr.fill();

        // Gold buckle
        const buckleS = bandH * 0.9;
        cr.rectangle(-buckleS * 0.5, -bandH - 1 + (bandH - buckleS) * 0.5, buckleS, buckleS);
        cr.setSourceRGBA(0.98, 0.78, 0.25, 0.98);
        cr.fill();

        // Hat brim
        cr.rectangle(-brimW * 0.5, -brimH * 0.5, brimW, brimH);
        cr.setSourceRGBA(0.12, 0.14, 0.18, 0.99);
        cr.fill();

        cr.restore();
    }

    _attachAnchorWindow(metaWin, offsetX, winActor) {
        this._anchor.attach(metaWin, offsetX, winActor);
    }

    _releaseFromWindow() {
        this._anchor.detach();
        if (this.state === 'RESTING') {
            this.setState('FALLING');
            this.vx = 0;
            this.vy = 0;
        }
    }

    _detachAnchorWindow() {
        this._anchor.detach();
    }

    _syncAnchorImmediate() {
        if (this.expired || !this.actor || !this._anchor.metaWindow || this.state !== 'RESTING') return;
        if (!this._anchor.isValid()) {
            this._releaseFromWindow();
            return;
        }
        const r = this._anchor.metaWindow.get_frame_rect();
        if (r.width <= 0 || r.height <= 0) return;

        const halfW = this._displayW * 0.4;
        const maxOff = Math.max(halfW, r.width - halfW);
        this._anchor.offsetX = Math.max(halfW, Math.min(maxOff, this._anchor.offsetX));
        this.centerX = r.x + this._anchor.offsetX;
        this.feetY = r.y + 1;
        this._syncActorPosition();
    }

    update(windows, forceBackground, dockContainer, floorYByMonitor) {
        if (this.expired || !this.actor) return;

        if (this._popTicks > 0) {
            this._popTicks--;
            const p = 1 - this._popTicks / 10;
            const s = p < 0.6 ? 0.78 + (p / 0.6) * 0.32 : 1.10 - ((p - 0.6) / 0.4) * 0.10;
            this.actor.set_scale(s, s);
        } else if (this.actor.scale_x !== 1 || this.actor.scale_y !== 1) {
            this.actor.set_scale(1, 1);
        }

        if (this.state === 'HELD') {
            reparentActor(this.actor, Main.layoutManager.uiGroup, true);
            Main.layoutManager.uiGroup.set_child_above_sibling(this.actor, null);
            this._syncActorPosition();
            return;
        }

        let landedWinEntry = null;

        if (this.state === 'RESTING' && this._anchor.metaWindow) {
            landedWinEntry = windows.find(w => !w.isDock && w.metaWindow === this._anchor.metaWindow) || null;
            if (landedWinEntry) {
                const r = landedWinEntry.rect;
                const halfW = this._displayW * 0.4;
                const maxOff = Math.max(halfW, r.width - halfW);
                this._anchor.offsetX = Math.max(halfW, Math.min(maxOff, this._anchor.offsetX));
                this.centerX = r.x + this._anchor.offsetX;
                this.feetY = r.y + 1;
                this._anchor.windowActor = applySurfaceLayering(
                    this.actor, landedWinEntry, false, null, forceBackground, dockContainer, this._settings
                );
                this._syncActorPosition();
                return;
            }
            this._releaseFromWindow();
        }

        if (this.state === 'RESTING') {
            const monitor = getMonitorForPoint(this.centerX, this.feetY);
            const floorY = getMonitorFloorY(monitor, floorYByMonitor);
            let stillSupported = false;

            if (this._landedOnDock) {
                for (let i = windows.length - 1; i >= 0; i--) {
                    const win = windows[i];
                    if (!win.isDock) continue;
                    const r = win.rect;
                    if (this.centerX >= r.x && this.centerX <= r.x + r.width &&
                        Math.abs(this.feetY - r.y) <= 14) {
                        this.feetY = r.y + 1;
                        this._landedDockContainer = win.dockContainer || dockContainer;
                        stillSupported = true;
                        break;
                    }
                }
            } else if (Math.abs(this.feetY - floorY) <= 14) {
                this.feetY = floorY + 1;
                stillSupported = true;
            }

            if (!stillSupported) {
                this._landedOnDock = false;
                this._landedDockContainer = null;
                this.setState('FALLING');
            } else {
                this._anchor.windowActor = applySurfaceLayering(
                    this.actor, null, this._landedOnDock, this._landedDockContainer, forceBackground, dockContainer, this._settings
                );
                this._syncActorPosition();
                return;
            }
        }

        // --- FALLING ---
        const prevFeetY = this.feetY;
        this.vy = Math.min(28, this.vy + GRAVITY);
        this.vx *= 0.94;
        this.centerX += this.vx;
        this.feetY += this.vy;

        const stageW = global.stage.width;
        const stageH = global.stage.height;
        this.centerX = Math.max(this._displayW * 0.4, Math.min(stageW - this._displayW * 0.4, this.centerX));
        if (this.feetY > stageH + 120) {
            this.expired = true;
            return;
        }

        const monitor = getMonitorForPoint(this.centerX, this.feetY);
        const floorY = getMonitorFloorY(monitor, floorYByMonitor);
        const ceilingY = monitor ? monitor.y : 0;

        let hitSurface = false;
        if (this.vy >= 0) {
            const maxStep = Math.max(26, this.vy + 6);
            for (let i = windows.length - 1; i >= 0; i--) {
                const win = windows[i];
                const r = win.rect;
                if (win.isDock && r.y >= floorY) continue;

                const margin = win.isDock ? 2 : Math.min(12, r.width * 0.12);
                const inX = (this.centerX >= r.x + margin) && (this.centerX <= r.x + r.width - margin);
                const inY = (this.feetY >= r.y) && (prevFeetY <= r.y + maxStep);

                if (inX && inY && (r.y - this._displayH >= ceilingY - 8)) {
                    this.feetY = r.y + 1;
                    this.vx = 0;
                    this.vy = 0;
                    this.setState('RESTING');
                    hitSurface = true;
                    landedWinEntry = win;

                    if (!win.isDock && win.metaWindow) {
                        this._attachAnchorWindow(win.metaWindow, this.centerX - r.x, win.actor);
                        this._landedOnDock = false;
                        this._landedDockContainer = null;
                    } else {
                        this._detachAnchorWindow();
                        this._landedOnDock = !!win.isDock;
                        this._landedDockContainer = win.dockContainer || dockContainer || null;
                    }
                    break;
                }
            }

            if (!hitSurface && this.feetY >= floorY) {
                this._detachAnchorWindow();
                this._landedOnDock = false;
                this._landedDockContainer = null;
                this.feetY = floorY + 1;
                this.vx = 0;
                this.vy = 0;
                this.setState('RESTING');
            }
        }

        if (this.state === 'RESTING') {
            this._anchor.windowActor = applySurfaceLayering(
                this.actor, landedWinEntry, this._landedOnDock, this._landedDockContainer,
                forceBackground, dockContainer, this._settings
            );
        } else {
            this._anchor.windowActor = null;
            if (forceBackground && Main.layoutManager._backgroundGroup) {
                reparentActor(this.actor, Main.layoutManager._backgroundGroup, false);
            } else {
                reparentActor(this.actor, Main.layoutManager.uiGroup, true);
                keepBelowTopPanel(this.actor);
            }
        }

        this._syncActorPosition();
    }

    destroy() {
        this._detachAnchorWindow();
        if (this._drawingArea) {
            if (this._repaintId) {
                this._drawingArea.disconnect(this._repaintId);
                this._repaintId = 0;
            }
            this._drawingArea.destroy();
            this._drawingArea = null;
        }
        if (this.actor) {
            if (this._pressId) {
                this.actor.disconnect(this._pressId);
                this._pressId = 0;
            }
            const p = this.actor.get_parent();
            if (p === Main.layoutManager.uiGroup) {
                Main.layoutManager.removeChrome(this.actor);
            } else if (p) {
                p.remove_child(this.actor);
            }
            this.actor.destroy();
            this.actor = null;
        }
        this._callbacks = null;
        this._settings = null;
    }
}

/**
 * Orchestrates interactive snow grabbing, snowball rolling/packing,
 * throwing snowballs at Santas, and stacking big snowballs into snowmen.
 */
export class SnowInteractionManager {
    constructor(settings, snowManager) {
        this._settings = settings;
        this._snowManager = snowManager;
        this._snowballs = [];
        this._snowmen = [];
        this._particles = new SnowParticlePool();

        this._held = null; // { kind: 'ball'|'snowman', item, offsetX, offsetY, history, lastRollX, lastRollY }
        this._modalGrab = null;
        this._eventActor = null;
        this._eventActorId = 0;
        this._overviewSignalId = 0;

        this._snapIndicator = new St.DrawingArea({
            reactive: false,
            visible: false,
            width: 56,
            height: 56,
        });
        this._snapIndicator._gnomeletsOwned = true;
        this._snapIndicatorTarget = null;
        this._snapIndicatorMode = 'stack'; // 'stack' | 'merge'
        this._snapIndicatorRepaintId = this._snapIndicator.connect('repaint', area => this._onPaintSnapIndicator(area));
        Main.layoutManager.addChrome(this._snapIndicator);

        this._snowInteractionEnabled = this._settings.get_boolean('snow-interaction');
        this._overviewSignalId = Main.overview.connect('showing', () => this._cancelGrab());
    }

    hasActiveObjects() {
        return this._snowballs.length > 0 ||
            this._snowmen.length > 0 ||
            this._held !== null ||
            (this._particles && this._particles.hasActive);
    }

    getSnowballs() {
        return this._snowballs;
    }

    getSnowmen() {
        return this._snowmen;
    }

    syncSettings() {
        this._snowInteractionEnabled = this._settings.get_boolean('snow-interaction');
        if (!this._snowInteractionEnabled) {
            this._cancelGrab();
        }
    }

    updateScale() {
        for (const ball of this._snowballs) ball.updateScale();
        for (const sm of this._snowmen) sm.updateScale();
    }

    clear() {
        this._cancelGrab();
        for (const ball of this._snowballs) ball.destroy();
        this._snowballs = [];
        for (const sm of this._snowmen) sm.destroy();
        this._snowmen = [];
        this._hideSnapIndicator();
    }

    /**
     * Called when the user presses & holds left mouse button on accumulated snow.
     */
    handleSnowGrab(cap, localX, stageX, stageY, _event) {
        if (!this._snowInteractionEnabled) return;
        if (this._held) this._cancelGrab();

        const scooped = cap.scoopSnow(localX, 16, 2.8);
        if (scooped <= 0) return;

        // Enforce soft cap on loose snowballs
        while (this._snowballs.length >= MAX_SNOWBALLS) {
            const oldest = this._snowballs.find(b => b.state === 'RESTING') || this._snowballs[0];
            if (!oldest) break;
            oldest.destroy();
            this._snowballs.splice(this._snowballs.indexOf(oldest), 1);
        }

        const radius = getSmallBallRadius(this._settings);
        const ball = new Snowball(stageX, stageY, radius, this._settings, this._ballCallbacks());
        this._snowballs.push(ball);
        this._particles.burst(stageX, stageY, 6, 0.55);

        this._beginPointerGrab('ball', ball, stageX, stageY);
    }

    _ballCallbacks() {
        return {
            onPickUp: (ball, event) => {
                if (!this._snowInteractionEnabled || this._held) return;
                const [stageX, stageY] = event.get_coords();
                ball._detachAnchorWindow();
                ball._landedOnDock = false;
                ball._landedDockContainer = null;
                ball.vx = 0;
                ball.vy = 0;
                ball.setState('HELD');
                this._beginPointerGrab('ball', ball, stageX, stageY);
            },
            onDissolve: (ball) => {
                if (ball.state === 'HELD') return;
                this._particles.burst(ball.centerX, ball.centerY, ball.isLarge ? 14 : 8, 0.8);
                ball.expired = true;
            },
            onBecameLarge: (ball) => {
                this._particles.burst(ball.centerX, ball.centerY, 10, 0.75);
            },
            onHitGnomelet: (gnomelet, ball) => {
                if (typeof gnomelet.onSnowballHit === 'function') {
                    gnomelet.onSnowballHit(ball.vx, ball.vy, ball);
                }
                this._particles.burst(ball.centerX, ball.centerY, ball.isLarge ? 16 : 12, 1.0);
            },
            onSplash: (x, y, count, speedScale) => {
                this._particles.burst(x, y, count, speedScale);
            },
        };
    }

    _snowmanCallbacks() {
        return {
            onPickUp: (snowman, event) => {
                if (!this._snowInteractionEnabled || this._held) return;
                const [stageX, stageY] = event.get_coords();
                snowman._detachAnchorWindow();
                snowman._landedOnDock = false;
                snowman._landedDockContainer = null;
                snowman.vx = 0;
                snowman.vy = 0;
                snowman.setState('HELD');
                this._beginPointerGrab('snowman', snowman, stageX, stageY);
            },
            onDissolve: (snowman) => {
                if (snowman.state === 'HELD') return;
                this._particles.burst(snowman.centerX, snowman.feetY - snowman.displayH * 0.5, 18, 1.05);
                snowman.expired = true;
            },
        };
    }

    _ensureEventActor() {
        if (this._eventActor) return this._eventActor;
        this._eventActor = new Clutter.Actor({
            width: 0,
            height: 0,
            reactive: true,
        });
        this._eventActor._gnomeletsOwned = true;
        Main.layoutManager.uiGroup.add_child(this._eventActor);
        this._eventActorId = this._eventActor.connect('event', (_actor, event) => this._onModalEvent(event));
        return this._eventActor;
    }

    _beginPointerGrab(kind, item, stageX, stageY) {
        const eventActor = this._ensureEventActor();
        try {
            this._modalGrab = Main.pushModal(eventActor);
        } catch (e) {
            console.error('[Gnomelets] Failed pushing modal for snow drag:', e);
            this._modalGrab = null;
            item.setState(kind === 'ball' ? 'FLYING' : 'FALLING');
            return;
        }

        const now = GLib.get_monotonic_time() / 1000;
        const offsetX = item.centerX - stageX;
        const offsetY = (kind === 'ball' ? item.centerY : item.feetY) - stageY;

        this._held = {
            kind,
            item,
            offsetX,
            offsetY,
            history: [{ x: stageX, y: stageY, time: now }],
            lastRollX: stageX,
            lastRollY: stageY,
            rollCrumbCounter: 0,
        };
    }

    _onModalEvent(event) {
        if (!this._held) return Clutter.EVENT_PROPAGATE;

        const type = event.type();
        if (type === Clutter.EventType.KEY_PRESS) {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this._cancelGrab();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }

        if (type === Clutter.EventType.MOTION || type === Clutter.EventType.TOUCH_UPDATE) {
            const [stageX, stageY] = event.get_coords();
            this._updateHeldPosition(stageX, stageY);
            return Clutter.EVENT_STOP;
        }

        if (type === Clutter.EventType.BUTTON_RELEASE || type === Clutter.EventType.TOUCH_END) {
            const [stageX, stageY] = event.get_coords();
            this._updateHeldPosition(stageX, stageY);
            this._releaseHeld();
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _updateHeldPosition(stageX, stageY) {
        if (!this._held) return;
        const h = this._held;
        const now = GLib.get_monotonic_time() / 1000;

        h.history.push({ x: stageX, y: stageY, time: now });
        while (h.history.length > 0 && now - h.history[0].time > 180) {
            h.history.shift();
        }

        if (h.kind === 'ball') {
            h.item.centerX = stageX + h.offsetX;
            h.item.centerY = stageY + h.offsetY;
            h.item._syncActorPosition();

            // Roll & pack snow if dragged across accumulated snow caps
            this._tryRollThroughSnow(h, stageX, stageY);
            this._updateSnapPreview(h.item);
        } else {
            h.item.centerX = stageX + h.offsetX;
            h.item.feetY = stageY + h.offsetY;
            h.item._syncActorPosition();
        }
    }

    _tryRollThroughSnow(held, stageX, stageY) {
        const ball = held.item;
        const moveDist = Math.hypot(stageX - held.lastRollX, stageY - held.lastRollY);
        held.lastRollX = stageX;
        held.lastRollY = stageY;

        if (moveDist < 1.5 || !this._snowManager || !this._snowManager.enabled) return;
        const maxR = getMaxBallRadius(this._settings);
        if (ball.radius >= maxR) return;

        const ballBottom = ball.centerY + ball.radius;
        for (const cap of this._snowManager.getWindowCaps()) {
            if (!cap || !cap.hasSnow || cap._closing || cap._inBackground) continue;
            const capX = cap.actor ? cap.actor.x : cap.lastX;
            const localX = ball.centerX - capX;
            if (localX < -10 || localX > cap.width + 10) continue;

            const snowH = cap.getSnowHeightAt(localX);
            if (snowH < 0.25) continue;

            const surfaceY = cap.getSnowSurfaceY(localX);
            if (Math.abs(ballBottom - surfaceY) <= ball.radius + 22) {
                const scooped = cap.scoopSnow(localX, Math.max(10, ball.radius * 0.85), Math.min(1.6, moveDist * 0.04));
                if (scooped > 0) {
                    const gained = Math.min(2.0, moveDist * ROLL_PACK_PER_PX);
                    ball.setRadius(ball.radius + gained);
                    held.rollCrumbCounter += moveDist;
                    if (held.rollCrumbCounter >= 28) {
                        held.rollCrumbCounter = 0;
                        this._particles.burst(ball.centerX, surfaceY, 3, 0.45);
                    }
                    break;
                }
            }
        }
    }

    _findBestSnapCandidate(heldBall) {
        const scale = getScaleFactor(this._settings);
        const previewDist = SNAP_PREVIEW_DIST * scale;

        if (heldBall.isLarge) {
            // Priority 1: Snap onto an incomplete 2-ball Snowman stack
            let best = null;
            let bestDist = previewDist;
            for (const sm of this._snowmen) {
                if (sm.expired || sm.state !== 'RESTING' || sm.isComplete) continue;
                const snapPt = sm.getNextSnapPoint(heldBall.radius);
                if (!snapPt) continue;
                const d = Math.hypot(heldBall.centerX - snapPt.x, heldBall.centerY - snapPt.y);
                if (d < bestDist) {
                    bestDist = d;
                    best = { mode: 'stack-snowman', target: sm, snapPt, dist: d };
                }
            }
            if (best) return best;

            // Priority 2: Snap onto a standing Big Snowball to start a 2-ball Snowman stack
            for (const other of this._snowballs) {
                if (other === heldBall || other.expired || other.state !== 'RESTING' || !other.isLarge) continue;
                const nextR = Math.min(heldBall.radius, Math.max(getBigBallMinRadius(this._settings) * 0.8, other.radius * 0.88));
                const snapPt = {
                    x: other.centerX,
                    y: other.centerY - (other.radius + nextR) * 0.76,
                    radius: nextR,
                };
                const d = Math.hypot(heldBall.centerX - snapPt.x, heldBall.centerY - snapPt.y);
                if (d < bestDist) {
                    bestDist = d;
                    best = { mode: 'stack-ball', target: other, snapPt, dist: d };
                }
            }
            return best;
        }

        // Small snowball near another resting snowball -> merge/pack together!
        let bestMerge = null;
        let bestMergeDist = previewDist;
        const maxR = getMaxBallRadius(this._settings);
        for (const other of this._snowballs) {
            if (other === heldBall || other.expired || other.state !== 'RESTING' || other.radius >= maxR) continue;
            const d = Math.hypot(heldBall.centerX - other.centerX, heldBall.centerY - other.centerY);
            if (d < Math.min(bestMergeDist, heldBall.radius + other.radius + 18 * scale)) {
                bestMergeDist = d;
                bestMerge = {
                    mode: 'merge',
                    target: other,
                    snapPt: { x: other.centerX, y: other.centerY, radius: Math.min(maxR, other.radius + 4) },
                    dist: d,
                };
            }
        }
        return bestMerge;
    }

    _updateSnapPreview(heldBall) {
        const candidate = this._findBestSnapCandidate(heldBall);
        if (!candidate) {
            this._hideSnapIndicator();
            return;
        }

        this._snapIndicatorTarget = candidate;
        this._snapIndicatorMode = candidate.mode === 'merge' ? 'merge' : 'stack';

        const r = Math.ceil(candidate.snapPt.radius + 6);
        const size = r * 2;
        this._snapIndicator.set_size(size, size);
        this._snapIndicator.set_position(
            Math.floor(candidate.snapPt.x - r),
            Math.floor(candidate.snapPt.y - r)
        );
        this._snapIndicator.visible = true;
        Main.layoutManager.uiGroup.set_child_above_sibling(this._snapIndicator, null);
        this._snapIndicator.queue_repaint();
    }

    _hideSnapIndicator() {
        this._snapIndicatorTarget = null;
        if (this._snapIndicator) {
            this._snapIndicator.visible = false;
        }
    }

    _onPaintSnapIndicator(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        if (!this._snapIndicatorTarget) {
            cr.$dispose();
            return;
        }

        const cx = w * 0.5;
        const cy = h * 0.5;
        const r = Math.max(4, this._snapIndicatorTarget.snapPt.radius);

        cr.setDash([5, 4], 0);
        cr.setLineWidth(2.0);
        if (this._snapIndicatorMode === 'stack') {
            cr.setSourceRGBA(0.65, 0.92, 1.0, 0.9);
        } else {
            cr.setSourceRGBA(1.0, 1.0, 1.0, 0.85);
        }
        cr.arc(cx, cy, r, 0, Math.PI * 2);
        cr.stroke();

        cr.setSourceRGBA(0.85, 0.96, 1.0, 0.18);
        cr.arc(cx, cy, r, 0, Math.PI * 2);
        cr.fill();

        cr.$dispose();
    }

    _computeReleaseVelocity(history) {
        if (!history || history.length < 2) return { vx: 0, vy: 0 };

        const now = GLib.get_monotonic_time() / 1000;
        const last = history[history.length - 1];
        if (now - last.time > 100) return { vx: 0, vy: 0 };

        let prev = history[0];
        for (let i = history.length - 2; i >= 0; i--) {
            const dt = last.time - history[i].time;
            if (dt >= 40 && dt <= 140) {
                prev = history[i];
                break;
            }
        }

        const dt = last.time - prev.time;
        if (dt <= 0) return { vx: 0, vy: 0 };

        const SCALE_FACTOR = 0.45;
        let vx = ((last.x - prev.x) / dt) * UPDATE_INTERVAL_MS * SCALE_FACTOR;
        let vy = ((last.y - prev.y) / dt) * UPDATE_INTERVAL_MS * SCALE_FACTOR;

        const speed = Math.hypot(vx, vy);
        if (speed > MAX_THROW_SPEED) {
            const ratio = MAX_THROW_SPEED / speed;
            vx *= ratio;
            vy *= ratio;
        }
        return { vx, vy };
    }

    _popModalGrab() {
        if (this._modalGrab) {
            try {
                Main.popModal(this._modalGrab);
            } catch (_e) { }
            this._modalGrab = null;
        }
    }

    cancelGrab() {
        this._cancelGrab();
    }

    _cancelGrab() {
        this._popModalGrab();
        this._hideSnapIndicator();
        if (!this._held) return;
        const { kind, item } = this._held;
        this._held = null;
        if (!item.expired) {
            item.vx = 0;
            item.vy = 0;
            item.setState(kind === 'ball' ? 'FLYING' : 'FALLING');
        }
    }

    _releaseHeld() {
        this._popModalGrab();
        this._hideSnapIndicator();
        if (!this._held) return;

        const { kind, item, history } = this._held;
        this._held = null;
        if (item.expired) return;

        const vel = this._computeReleaseVelocity(history);
        const speed = Math.hypot(vel.vx, vel.vy);
        const scale = getScaleFactor(this._settings);

        if (kind === 'ball') {
            // Check snap / stack / merge when gently released near a candidate
            const candidate = this._findBestSnapCandidate(item);
            if (candidate && candidate.dist <= SNAP_DROP_DIST * scale && speed < 14) {
                if (candidate.mode === 'stack-ball') {
                    this._stackTwoBallsIntoSnowman(candidate.target, item);
                    return;
                }
                if (candidate.mode === 'stack-snowman') {
                    this._addBallToSnowman(candidate.target, item);
                    return;
                }
                if (candidate.mode === 'merge') {
                    const target = candidate.target;
                    const newR = Math.min(
                        getMaxBallRadius(this._settings),
                        Math.max(target.radius, item.radius) + Math.min(target.radius, item.radius) * 0.68
                    );
                    target.setRadius(newR);
                    this._particles.burst(target.centerX, target.centerY, 8, 0.7);
                    item.expired = true;
                    if (item.actor) item.actor.visible = false;
                    return;
                }
            }

            if (speed >= THROW_SPEED_THRESHOLD) {
                const factor = item.isLarge ? 0.45 : 1.0;
                item.vx = vel.vx * factor;
                item.vy = vel.vy * factor;
            } else {
                item.vx = 0;
                item.vy = 0;
            }
            item.setState('FLYING');
        } else {
            item.vx = vel.vx * 0.35;
            item.vy = vel.vy * 0.35;
            item.setState('FALLING');
        }
    }

    _stackTwoBallsIntoSnowman(bottomBall, topBall) {
        while (this._snowmen.length >= MAX_SNOWMEN) {
            const oldest = this._snowmen.shift();
            if (oldest) oldest.destroy();
        }

        const feetY = bottomBall.centerY + bottomBall.radius;
        const snowman = new Snowman(
            bottomBall.centerX,
            feetY,
            [bottomBall.radius, topBall.radius],
            this._settings,
            this._snowmanCallbacks()
        );
        // Transfer surface anchor from bottom ball
        if (bottomBall._anchor.metaWindow) {
            snowman._attachAnchorWindow(
                bottomBall._anchor.metaWindow,
                bottomBall._anchor.offsetX,
                bottomBall._anchor.windowActor
            );
        } else {
            snowman._landedOnDock = bottomBall._landedOnDock;
            snowman._landedDockContainer = bottomBall._landedDockContainer;
        }
        snowman.setState('RESTING');

        this._snowmen.push(snowman);
        this._particles.burst(snowman.centerX, feetY - bottomBall.radius * 1.6, 10, 0.75);

        bottomBall.expired = true;
        topBall.expired = true;
        if (bottomBall.actor) bottomBall.actor.visible = false;
        if (topBall.actor) topBall.actor.visible = false;
    }

    _addBallToSnowman(snowman, topBall) {
        if (snowman.addBall(topBall.radius)) {
            this._particles.burst(snowman.centerX, snowman.feetY - snowman.displayH * 0.7, 18, 1.1);
        }
        topBall.expired = true;
        if (topBall.actor) topBall.actor.visible = false;
    }

    update(windows, forceBackground, dockContainer, floorYByMonitor, gnomelets) {
        const snowCaps = this._snowManager ? Array.from(this._snowManager.getWindowCaps()) : null;

        for (let i = this._snowballs.length - 1; i >= 0; i--) {
            const ball = this._snowballs[i];
            ball.update(windows, forceBackground, dockContainer, floorYByMonitor, gnomelets, snowCaps);
            if (ball.expired) {
                ball.destroy();
                this._snowballs.splice(i, 1);
            }
        }

        for (let i = this._snowmen.length - 1; i >= 0; i--) {
            const sm = this._snowmen[i];
            sm.update(windows, forceBackground, dockContainer, floorYByMonitor);
            if (sm.expired) {
                sm.destroy();
                this._snowmen.splice(i, 1);
            }
        }

        if (this._particles) {
            this._particles.update(forceBackground);
        }
    }

    destroy() {
        this._cancelGrab();
        if (this._overviewSignalId) {
            Main.overview.disconnect(this._overviewSignalId);
            this._overviewSignalId = 0;
        }
        this.clear();

        if (this._snapIndicator) {
            if (this._snapIndicatorRepaintId) {
                this._snapIndicator.disconnect(this._snapIndicatorRepaintId);
                this._snapIndicatorRepaintId = 0;
            }
            const p = this._snapIndicator.get_parent();
            if (p === Main.layoutManager.uiGroup) {
                Main.layoutManager.removeChrome(this._snapIndicator);
            } else if (p) {
                p.remove_child(this._snapIndicator);
            }
            this._snapIndicator.destroy();
            this._snapIndicator = null;
        }

        if (this._eventActor) {
            if (this._eventActorId) {
                this._eventActor.disconnect(this._eventActorId);
                this._eventActorId = 0;
            }
            const p = this._eventActor.get_parent();
            if (p) p.remove_child(this._eventActor);
            this._eventActor.destroy();
            this._eventActor = null;
        }

        if (this._particles) {
            this._particles.destroy();
            this._particles = null;
        }

        this._snowManager = null;
        this._settings = null;
    }
}
