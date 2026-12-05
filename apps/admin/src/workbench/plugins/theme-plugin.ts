import type { PluginDefinition } from "../types";
import { ThemePane } from "../panes/theme-pane";
import {
  tokyoNightLightTheme,
  tokyoNightStormTheme,
  tokyoNightTheme
} from "../theme/tokyo-night";

export const themePlugin: PluginDefinition = {
  id: "theme-system",
  label: "Theme System",
  description: "Registers Tokyo Night Material Design 3 workbench themes and site theme tools.",
  activate(context) {
    context.registerTheme(tokyoNightTheme);
    context.registerTheme(tokyoNightStormTheme);
    context.registerTheme(tokyoNightLightTheme);
    context.registerCommand({
      id: "preferences.changeTheme",
      title: "Preferences: Change Editor Theme (Tokyo Night)",
      keywords: ["theme", "color", "appearance", "tokyo", "night", "material", "dark", "light"],
      handler(api) {
        api.showThemePicker();
      }
    });
    context.registerCommand({
      id: "theme.createThemeGroup",
      title: "Theme: Create Theme Group",
      keywords: ["theme", "group", "css", "js", "create"],
      handler(api) {
        api.startThemeGroupCreate();
      }
    });
    context.registerWorkbenchContribution({
      component: ThemePane,
      defaultGroupId: "edit",
      id: "theme-pane",
      kind: "pane",
      paneId: "theme",
      tabLabel: "Theme",
      title: "Theme"
    });
  }
};
