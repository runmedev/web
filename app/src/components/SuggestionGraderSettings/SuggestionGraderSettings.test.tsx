// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { it, expect } from 'vitest'
import { getGraderSettings } from '../../lib/suggestionGrader'
import { mockGraderSources } from '../../lib/suggestionGraderTestFixture'
import { SuggestionGraderSettings } from './SuggestionGraderSettings'
it('saves a vault name and mounted notebook after explicit opt-in', async () => {
  localStorage.clear()
  mockGraderSources()
  render(<SuggestionGraderSettings />)
  fireEvent.change(screen.getByLabelText('OpenAI key in Key Vault'), {
    target: { value: 'review' },
  })
  const picker = screen.getByRole('combobox', { name: 'Instructions notebook' })
  fireEvent.change(picker, { target: { value: 'rls' } })
  await screen.findByRole('option', { name: 'Editorial/rules.runme' })
  fireEvent.keyDown(picker, { key: 'Enter' })
  expect(screen.queryByRole('listbox')).toBeNull()
  expect((picker as HTMLInputElement).value).toBe('rules.runme')
  fireEvent.change(picker, { target: { value: 'nonexistent' } })
  await screen.findByText('No matching notebooks.')
  fireEvent.keyDown(picker, { key: 'Escape' })
  expect((picker as HTMLInputElement).value).toBe('rules.runme')
  fireEvent.click(
    screen.getByLabelText('Enable automatic predictions when reviewing')
  )
  expect(getGraderSettings().enabled).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Save grader settings' }))
  await waitFor(() =>
    expect(getGraderSettings()).toMatchObject({
      enabled: true,
      keyName: 'review',
      instructionsUri: 'local://file/rules',
    })
  )
  expect(localStorage.getItem('runme.suggestion-grader.v1')).not.toContain(
    'test-key'
  )
})
