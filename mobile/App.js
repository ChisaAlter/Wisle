import { StatusBar } from 'expo-status-bar';
import { StyleSheet, Text, View } from 'react-native';

export default function App() {
  return (
    <View style={styles.root}>
      <StatusBar style="dark" />
      <Text style={styles.kicker}>Wisle 移动端</Text>
      <Text style={styles.title}>扫描桌面端二维码连接</Text>
      <Text style={styles.lead}>
        请用 Wisle Android 应用或浏览器打开配对链接。
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#f5f6f7',
    justifyContent: 'center',
    padding: 24,
    gap: 12,
  },
  kicker: {
    color: '#81858c',
    fontSize: 13,
  },
  title: {
    color: '#0f1115',
    fontSize: 22,
    fontWeight: '600',
  },
  lead: {
    color: '#61656b',
    fontSize: 15,
    lineHeight: 22,
  },
});
