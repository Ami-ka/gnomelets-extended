import GObject from 'gi://GObject';
import St from 'gi://St';
import Gio from 'gi://Gio';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

import { RESOURCE_URI } from './utils.js';

/**
 * Indicator for the extension.
 */
export const GnomeletIndicator = GObject.registerClass(
    class GnomeletIndicator extends PanelMenu.Button {
        _init(extension) {
            super._init(0.0, 'Gnomelets Indicator');

            this._extension = extension;
            this._manager = extension._manager;

            const iconFile = Gio.File.new_for_uri(`${RESOURCE_URI}/images/icon.png`);
            const gicon = new Gio.FileIcon({ file: iconFile });
            let icon = new St.Icon({
                gicon: gicon,
                style_class: 'system-status-icon',
            });
            this.add_child(icon);

            this._extension._settings.connectObject('changed', (settings, key) => {
                if (key === 'is-enabled') {
                    this._updateToggleLabel();
                } else if (key === 'snow-enabled') {
                    this._updateSnowToggleLabel();
                }
            }, this);

            // Item: Re-spawn
            this.respawnItem = new PopupMenu.PopupMenuItem(_('Re-spawn Gnomelets'));
            this.respawnItem.connectObject('activate', () => {
                this._manager._hardReset();
            }, this);
            this.menu.addMenuItem(this.respawnItem);

            // Item: Toggle
            this.toggleItem = new PopupMenu.PopupMenuItem('');
            this.toggleItem.connectObject('activate', () => {
                this._manager.toggleVisualization();
            }, this);
            this.menu.addMenuItem(this.toggleItem);

            // Item: Toggle Snowfall
            this.snowToggleItem = new PopupMenu.PopupMenuItem('');
            this.snowToggleItem.connectObject('activate', () => {
                this._manager.toggleSnow();
            }, this);
            this.menu.addMenuItem(this.snowToggleItem);

            // Item: Clear Snowballs & Snowmen
            this.clearSnowItem = new PopupMenu.PopupMenuItem(_('Clear Snowballs & Snowmen'));
            this.clearSnowItem.connectObject('activate', () => {
                this._manager.clearSnowObjects();
            }, this);
            this.menu.addMenuItem(this.clearSnowItem);

            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

            // Item: Settings
            this.settingsItem = new PopupMenu.PopupMenuItem(_('Settings'));
            this.settingsItem.connectObject('activate', () => {
                this._extension.openPreferences();
            }, this);
            this.menu.addMenuItem(this.settingsItem);

            this._updateToggleLabel();
            this._updateSnowToggleLabel();
        }

        _updateToggleLabel() {
            if (this._manager.isVisualizationEnabled) {
                this.toggleItem.label.text = _('Disable Gnomelets');
            } else {
                this.toggleItem.label.text = _('Enable Gnomelets');
            }
        }

        _updateSnowToggleLabel() {
            if (this._manager.isSnowEnabled) {
                this.snowToggleItem.label.text = _('Disable Snowfall');
            } else {
                this.snowToggleItem.label.text = _('Enable Snowfall');
            }
        }

        destroy() {
            this._extension?._settings?.disconnectObject(this);
            this._extension = null;
            this._manager = null;
            super.destroy();
        }
    });
