import './ReasoningSelect.css';
import Select from '../Select/Select';
import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n/context';
import config from '../../config/config';
import { reasoningApi, resolveReasoningLevels } from '../../models/reasoning';

export default function ReasoningSelect({ profile, onChange, variant = 'toolbar', effort = profile?.reasoningEffort }) {
  const defaultSetting = variant === 'default';
  const { t } = useI18n();
  const [capability, setCapability] = useState(null);
  const [defaultEffort, setDefaultEffort] = useState(() => config.get('reasoning.defaultEffort') || '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const provider = profile?.provider;
  const model = profile?.model;
  const api = reasoningApi(provider, profile?.baseUrl);
  const allowUnknown = provider === 'custom-openai' && api === 'responses';
  useEffect(() => {
    if (!provider || !model) return;
    let cancelled = false;
    resolveReasoningLevels(provider, model, { allowUnknown, api }).then((levels) => {
      if (!cancelled) setCapability({ provider, model, api, levels });
    });
    return () => { cancelled = true; };
  }, [provider, model, allowUnknown, api]);
  const levels = capability?.provider === provider && capability?.model === model && capability?.api === api
    ? capability.levels : [];
  if (!levels.length) return null;
  const configuredValue = defaultSetting ? defaultEffort : effort || '';
  const value = levels.includes(configuredValue) ? configuredValue : '';
  const title = t(defaultSetting ? 'llmSettings.defaultReasoningEffort' : 'llmSettings.reasoningEffort');
  const inheritLabel = t(defaultSetting ? 'llmSettings.reasoningAuto' : 'llmSettings.reasoningInherit');
  const valueLabel = value ? t(`llmSettings.reasoning_${value}`) : inheritLabel;
  const handleChange = async (nextValue) => {
    setSaving(true);
    setError('');
    try {
      if (defaultSetting) {
        await config.set('reasoning.defaultEffort', nextValue || null);
        setDefaultEffort(nextValue);
      } else await onChange?.({ id: profile.id, reasoningEffort: nextValue || null });
    } catch (err) { setError(err.message); }
    finally { setSaving(false); }
  };
  const select = <Select
    className={variant === 'toolbar' ? 'reasoning-selector-toolbar' : ''}
    ariaLabel={title}
    title={`${title}: ${valueLabel}`}
    disabled={saving}
    value={value}
    onChange={handleChange}
    renderValue={variant !== 'toolbar' ? undefined : () => (
      <span className="reasoning-selector-label">
        <span className="reasoning-selector-title">{title}</span>
        <span className="reasoning-selector-value">{valueLabel}</span>
      </span>
    )}
  >
    <option value="">{inheritLabel}</option>
    {levels.map((level) => <option key={level} value={level}>{t(`llmSettings.reasoning_${level}`)}</option>)}
  </Select>;
  if (variant === 'agent') return <label>{title}{select}</label>;
  if (defaultSetting) {
    return <div className="reasoning-selector reasoning-selector-default">
      <span className="reasoning-selector-title">{title}</span>
      {select}
      {error && <span role="alert">{error}</span>}
    </div>;
  }
  return select;
}
