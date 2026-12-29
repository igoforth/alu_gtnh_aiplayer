package alu.aiplayer.asm;

import java.util.Map;

import cpw.mods.fml.relauncher.IFMLLoadingPlugin;

/**
 * Early FML loading plugin that installs {@link RewardQuotaTransformer} so AI bots in a player's team or party do not
 * multiply Vending Machine cooldown trade quotas or BetterQuesting party quest rewards.
 */
@IFMLLoadingPlugin.MCVersion("1.7.10")
@IFMLLoadingPlugin.Name("AiPlayerCorePlugin")
@IFMLLoadingPlugin.TransformerExclusions({ "alu.aiplayer.asm." })
public final class AiPlayerCorePlugin implements IFMLLoadingPlugin {

    @Override
    public String[] getASMTransformerClass() {
        return new String[] { "alu.aiplayer.asm.RewardQuotaTransformer" };
    }

    @Override
    public String getModContainerClass() {
        return null;
    }

    @Override
    public String getSetupClass() {
        return null;
    }

    @Override
    public void injectData(Map<String, Object> data) {}

    @Override
    public String getAccessTransformerClass() {
        return null;
    }
}
