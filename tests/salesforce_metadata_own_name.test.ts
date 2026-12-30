/** Salesforce metadata: a file is named by its own `fullName` child, never by one nested deeper. */
import { describe, expect, it } from 'vitest'

import { extractSalesforceMetadata } from '../src/languages/salesforce_metadata.js'

function names(content: string, filePath: string): string[] {
  return extractSalesforceMetadata(content, filePath).symbols.map((s) => `${s.kind} ${s.name}`)
}

// FORMAT-DERIVED: the shapes follow the Metadata API reference, where GlobalValueSet, Workflow and AssignmentRules carry no top-level fullName and hold it on nested values or rules (https://developer.salesforce.com/docs/atlas.en-us.api_meta.meta/api_meta/meta_globalvalueset.htm).
describe('a file with no fullName of its own', () => {
  it('a global value set is named by its file, not by its first value', () => {
    const got = names(
      '<?xml version="1.0"?>\n<GlobalValueSet xmlns="http://soap.sforce.com/2006/04/metadata">\n  <customValue>\n    <fullName>Red</fullName>\n    <default>true</default>\n  </customValue>\n  <masterLabel>Colors</masterLabel>\n  <sorted>false</sorted>\n</GlobalValueSet>\n',
      'force-app/main/default/globalValueSets/Colors.globalValueSet-meta.xml',
    )
    expect(got).toContain('sf_global_value_set Colors')
    expect(got).not.toContain('sf_global_value_set Red')
  })

  it('a workflow is named by its file, not by its first rule', () => {
    const got = names(
      '<Workflow xmlns="urn:test"><alerts><fullName>Notify</fullName></alerts></Workflow>',
      'force-app/main/default/workflows/Account.workflow-meta.xml',
    )
    expect(got.some((n) => n.endsWith(' Notify'))).toBe(false)
    expect(got.some((n) => n.startsWith('sf_workflow '))).toBe(true)
  })
})

describe('an object file whose first fullName sits on a field', () => {
  it('is named by its file', () => {
    const got = names(
      '<CustomObject xmlns="urn:test"><fields><fullName>Region__c</fullName><type>Text</type></fields><label>Invoice</label></CustomObject>',
      'force-app/main/default/objects/Invoice__c/Invoice__c.object-meta.xml',
    )
    expect(got).toContain('sf_object Invoice__c')
    expect(got).not.toContain('sf_object Region__c')
  })
})

describe('what stays as it was', () => {
  it('a direct fullName still names the file', () => {
    const got = names(
      '<GlobalValueSet xmlns="urn:test"><fullName>Shades</fullName><customValue><fullName>Red</fullName></customValue></GlobalValueSet>',
      'force-app/main/default/globalValueSets/Colors.globalValueSet-meta.xml',
    )
    expect(got).toContain('sf_global_value_set Shades')
  })

  it('a direct fullName that follows nested ones is still found', () => {
    const got = names(
      '<GlobalValueSet xmlns="urn:test"><customValue><fullName>Red</fullName></customValue><fullName>Shades</fullName></GlobalValueSet>',
      'force-app/main/default/globalValueSets/Colors.globalValueSet-meta.xml',
    )
    expect(got).toContain('sf_global_value_set Shades')
  })

  it('a prefixed root reads its prefixed direct fullName', () => {
    const got = names(
      '<?xml version="1.0"?><m:PermissionSetGroup xmlns:m="urn:test"><m:fullName>Sales &amp; Service</m:fullName></m:PermissionSetGroup>',
      'force-app/main/default/future/Fallback.future-meta.xml',
    )
    expect(got).toContain('sf_permission_set_group Sales & Service')
  })

  it('custom labels still list each label by its own fullName', () => {
    const got = names(
      '<CustomLabels xmlns="urn:test"><labels><fullName>First_Label</fullName><value>One</value></labels></CustomLabels>',
      'force-app/main/default/labels/CustomLabels.labels-meta.xml',
    )
    expect(got).toContain('sf_custom_label First_Label')
  })
})
