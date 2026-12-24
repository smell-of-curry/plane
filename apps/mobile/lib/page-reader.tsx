/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { parseDocument } from "htmlparser2";
import type { ChildNode, Element } from "domhandler";
import { useMemo } from "react";
import type { ReactNode } from "react";
import { Image, ScrollView, Text, View } from "react-native";
import { origin } from "./deployment";
import { localUrl } from "./logic";
import { ui, useColors } from "./ui";

const headings: Record<string,number> = { h1:25, h2:22, h3:20, h4:18, h5:17, h6:16 };
const block = /^(h[1-6]|li|ul|ol|table|blockquote|div|p|pre|image|img|hr|section|figure)$/;
const children = (node: Element) => node.children.filter((child): child is Element => child.type === "tag");

export function PageReader({html, onLink}: {html: string; onLink: (url:string) => void}) {
  const c = useColors();
  const document = useMemo(() => parseDocument(html), [html]);

  function inline(node:ChildNode, key:string, depth:number):ReactNode {
    if (depth > 48) return null;
    if (node.type === "text") return node.data;
    if (node.type !== "tag") return null;
    if (node.name === "br") return "\n";
    const tag = node.name;
    const href = node.attribs.href;
    const content = node.children.map((child,i) => inline(child, key+"."+i, depth+1));
    if (tag === "a" && href) {
      return <Text key={key} accessibilityRole="link" style={{color:c.primary, textDecorationLine:"underline"}} onPress={() => onLink(href)}>{content.length ? content : href}</Text>;
    }
    return <Text key={key} style={{
      fontWeight: tag === "strong" || tag === "b" ? "700" : undefined,
      fontStyle: tag === "em" || tag === "i" ? "italic" : undefined,
      textDecorationLine: tag === "u" ? "underline" : tag === "s" || tag === "del" ? "line-through" : undefined,
      backgroundColor: tag === "code" || tag === "mark" ? c.faint : undefined,
    }}>{content.length ? content : node.attribs["data-label"] || ""}</Text>;
  }

  function blocks(nodes: ChildNode[], key:string, depth:number): ReactNode {
    if (depth > 48) return null;
    const output: ReactNode[] = [];
    let runs: ChildNode[] = [];
    function flush() {
      if (runs.some((n) => n.type !== "text" || n.data.trim())) {
        output.push(<Text selectable key={key+"t"+output.length} style={[ui.body,{color:c.ink}]}>
          {runs.map((n,i) => inline(n,key+"s"+i,depth+1))}
        </Text>);
      }
      runs=[];
    }
    nodes.forEach((node,i) => {
      if (node.type !== "tag" || !block.test(node.name)) {
        if (node.type === "text" || node.type === "tag") runs.push(node);
        return;
      }
      flush();
      const id = key+"."+i;
      const tag = node.name;
      if (tag === "hr") output.push(<View key={id} style={{height:1,backgroundColor:c.line}}/>);
      else if (headings[tag]) output.push(
        <Text key={id} selectable style={{fontSize:headings[tag],fontWeight:"700",color:c.ink,lineHeight:headings[tag]+6,marginTop:6}}>
          {node.children.map((n,j) => inline(n,id+"."+j,depth+1))}
        </Text>
      );
      else if (tag === "img" || tag === "image") {
        const src = node.attribs.src || node.attribs["data-src"] || "";
        const uri = localUrl(src,origin);
        const alt = node.attribs.alt || "Page image";
        if (uri) output.push(<Image key={id} accessibilityLabel={alt} resizeMode="contain"
          source={{uri}} style={{width:"100%",height:190,backgroundColor:c.faint,borderRadius:8}} />);
        else if (/^https?:\/\//i.test(src)) output.push(<Text key={id} accessibilityRole="link" onPress={() => onLink(src)} style={{color:c.primary}}>{alt} ↗</Text>);
      } else if (tag === "table") {
        const rows = children(node).flatMap((e) => e.name === "tr" ? [e] : children(e).filter((r) => r.name === "tr"));
        output.push(<ScrollView horizontal style={{maxWidth:"100%"}} key={id}>
          <View>{rows.map((row,r) => <View style={{flexDirection:"row"}} key={r}>
            {children(row).map((cell,j) => <View key={j} style={{
              width:152, padding:8,borderWidth:0.5,borderColor:c.line,backgroundColor:cell.name === "th" ? c.faint : c.surface,
            }}>{blocks(cell.children,id+"."+r+"."+j,depth+1)}</View>)}
          </View>)}</View>
        </ScrollView>);
      } else if (tag === "ul" || tag === "ol") {
        const start = Number(node.attribs.start) || 1;
        output.push(<View key={id} style={{gap:6}}>{children(node).map((entry,n) => {
          const checked = entry.attribs["data-checked"];
          const prefix = checked != null ? (checked === "true" ? "☑" : "☐") : tag === "ol" ? (start+n)+"." : "•";
          return <View key={n} style={{flexDirection:"row",gap:8}}>
            <Text style={[ui.body,{color:c.secondary}]}>{prefix}</Text>
            <View style={[ui.flex,ui.compact]}>{blocks(entry.children,id+"."+n,depth+1)}</View>
          </View>;
        })}</View>);
      } else {
        output.push(<View key={id} style={[
          ui.compact,
          tag === "blockquote" && {borderLeftWidth:3,borderColor:c.primary,paddingLeft:10},
          tag === "pre" && {backgroundColor:c.faint,borderRadius:8,padding:10},
        ]}>{blocks(node.children,id,depth+1)}</View>);
      }
    });
    flush();
    return output;
  }
  return <View style={ui.stack}>{blocks(document.children,"root",0)}</View>;
}
